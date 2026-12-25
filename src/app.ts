import Fastify, { FastifyBaseLogger, FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { logger } from "./logger.js";
import { CreateDoubtInput, Doubt, DoubtRepository, DoubtStatus, FeedFilters, InMemoryDoubtRepository } from "./doubts/repository.js";
import { FakeMatchingClient, MatchingClient } from "./matching/client.js";
import { FeedCache, InMemoryFeedCache } from "./cache/feed-cache.js";

interface CreateDoubtBody {
  authorUserId?: string;
  title?: string;
  description?: string;
  expertiseLevelIds?: string[];
}

interface UpdateStatusBody {
  status?: DoubtStatus;
}

interface ListByAuthorQuery {
  authorUserId?: string;
}

interface FeedQuery {
  expertiseLevelIds?: string;
  limit?: string;
  topic?: string;
  createdAfter?: string;
  status?: string;
}

type FeedEntry = Doubt & { matchType: "exact" | "related" };

const DEFAULT_FEED_LIMIT = 20;
const MIN_FEED_LIMIT = 1;
const MAX_FEED_LIMIT = 50;
// doubts are created far less often than the feed is read, so a short cache window trades a
// little staleness for meaningfully less read load on Postgres. No invalidation-on-write: a
// newly created doubt can take up to this long to appear in a cached feed response.
const FEED_CACHE_TTL_SECONDS = 30;
const VALID_STATUSES: DoubtStatus[] = ["open", "resolved", "closed"];

export function buildApp(
  doubtRepository: DoubtRepository = new InMemoryDoubtRepository(),
  matchingClient: MatchingClient = new FakeMatchingClient(),
  feedCache: FeedCache<FeedEntry> = new InMemoryFeedCache<FeedEntry>(),
  internalServiceToken: string | undefined = process.env.INTERNAL_SERVICE_TOKEN,
): FastifyInstance {
  const app = Fastify(
    process.env.NODE_ENV === "test"
      ? { logger: false }
      : { loggerInstance: logger as unknown as FastifyBaseLogger },
  );

  // Fastify's default JSON parser rejects an empty body when Content-Type: application/json is
  // set, even for methods like DELETE that legitimately have no body -- our own frontend sends
  // that header unconditionally on every request, so this bites any no-body call otherwise.
  app.addContentTypeParser("application/json", { parseAs: "string" }, (_request, body, done) => {
    if (body === "") {
      done(null, {});
      return;
    }
    try {
      done(null, JSON.parse(body as string));
    } catch (err) {
      done(err as Error, undefined);
    }
  });

  app.get("/healthz", async () => ({ status: "ok" }));

  // gated on the shared internal-service token, never the end-user identity header -- same
  // pattern as every other service's /internal/ routes
  app.addHook("preHandler", async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.url.startsWith("/internal/")) return;
    const token = request.headers["x-internal-service-token"];
    if (!token || token !== internalServiceToken) {
      request.log.warn("rejected internal request with missing/invalid service token");
      return reply.code(401).send({ error: "invalid internal service token" });
    }
  });

  const VALID_LOG_LEVELS = ["info", "debug", "error"];

  // runtime-mutable logging verbosity, no redeploy needed -- see src/logger.ts for the custom
  // info<debug<error severity ordering this project uses (not pino's default trace<debug<info<
  // warn<error<fatal).
  app.get("/internal/log-level", async (_request, reply) => {
    return reply.send({ level: logger.level });
  });

  app.post<{ Body: { level?: string } }>("/internal/log-level", async (request, reply) => {
    const { level } = request.body ?? {};
    if (typeof level !== "string" || !VALID_LOG_LEVELS.includes(level)) {
      return reply.code(400).send({ error: `level must be one of ${VALID_LOG_LEVELS.join(", ")}` });
    }
    logger.level = level;
    request.log.info({ level }, "log level changed at runtime");
    return reply.send({ level: logger.level });
  });

  app.post<{ Body: CreateDoubtBody }>("/doubts", async (request, reply) => {
    const { authorUserId, title, description, expertiseLevelIds } = request.body ?? {};
    if (!authorUserId || !title) {
      request.log.warn("create doubt rejected: missing required field");
      return reply.code(400).send({ error: "authorUserId and title are required" });
    }

    if (!expertiseLevelIds || expertiseLevelIds.length === 0) {
      return reply.code(400).send({ error: "at least one expertiseLevelId is required" });
    }

    const trimmedDescription = description !== undefined ? description.trim() : undefined;

    const input: CreateDoubtInput = {
      authorUserId,
      title,
      description: trimmedDescription,
      expertiseLevelIds: Array.from(new Set(expertiseLevelIds)),
    };
    const doubt = await doubtRepository.create(input);
    request.log.info({ doubtId: doubt.id }, "doubt created");
    return reply.code(201).send(doubt);
  });

  // titles for many doubts in one call (the parent view's session list); internal only
  app.post<{ Body: { ids?: unknown } }>("/internal/doubts/titles", async (request, reply) => {
    const ids = request.body?.ids;
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (!Array.isArray(ids) || ids.length > 100 || !ids.every((id) => typeof id === "string" && uuid.test(id))) {
      return reply.code(400).send({ error: "ids must be an array of up to 100 doubt ids" });
    }
    return { doubts: await doubtRepository.titlesByIds([...new Set(ids as string[])]) };
  });

  app.get<{ Params: { id: string } }>("/doubts/:id", async (request, reply) => {
    const doubt = await doubtRepository.getById(request.params.id);
    if (!doubt) {
      return reply.code(404).send({ error: "doubt not found" });
    }
    return reply.send(doubt);
  });

  // Gated on the internal service token, not the end-user identity header -- this is only ever
  // called by Resolution Service (closing a doubt once its resolution request is accepted), it
  // was never meant to be reachable directly, and previously had no auth check at all.
  function requireInternalToken(request: FastifyRequest, reply: FastifyReply): boolean {
    const token = request.headers["x-internal-service-token"];
    if (!token || token !== internalServiceToken) {
      request.log.warn("rejected internal request with missing/invalid service token");
      reply.code(401).send({ error: "invalid internal service token" });
      return false;
    }
    return true;
  }

  app.patch<{ Params: { id: string }; Body: UpdateStatusBody }>("/doubts/:id/status", async (request, reply) => {
    if (!requireInternalToken(request, reply)) return;

    const { status } = request.body ?? {};
    if (status !== "resolved" && status !== "closed") {
      return reply.code(400).send({ error: "status must be 'resolved' or 'closed'" });
    }

    const existing = await doubtRepository.getById(request.params.id);
    if (!existing) {
      return reply.code(404).send({ error: "doubt not found" });
    }

    // only an open doubt can transition -- resolved/closed are terminal
    if (existing.status !== "open") {
      return reply.code(409).send({ error: `doubt is already ${existing.status}` });
    }

    const updated = await doubtRepository.updateStatus(request.params.id, status);
    request.log.info({ doubtId: request.params.id, status }, "doubt status updated");
    return reply.send(updated);
  });

  // Compensating action for Resolution Service's accept flow: if accepting a request closes the
  // doubt but a downstream step (payment collection, meeting room creation) then fails, the doubt
  // must go back to 'open' so the poster can see and retry it, instead of it looking permanently
  // closed with no way forward. Idempotent -- reopening an already-open doubt is a no-op, not an
  // error, since the caller may retry this compensation after a partial failure of its own.
  app.post<{ Params: { id: string } }>("/doubts/:id/reopen", async (request, reply) => {
    if (!requireInternalToken(request, reply)) return;

    const existing = await doubtRepository.getById(request.params.id);
    if (!existing) {
      return reply.code(404).send({ error: "doubt not found" });
    }
    if (existing.status === "open") {
      return reply.send(existing);
    }

    const updated = await doubtRepository.updateStatus(request.params.id, "open");
    request.log.info({ doubtId: request.params.id }, "doubt reopened after failed acceptance");
    return reply.send(updated);
  });

  app.get<{ Querystring: ListByAuthorQuery }>("/doubts", async (request, reply) => {
    const { authorUserId } = request.query;
    if (!authorUserId) {
      return reply.code(400).send({ error: "authorUserId is required" });
    }
    const doubts = await doubtRepository.listByAuthor(authorUserId);
    return reply.send(doubts);
  });

  // admin dashboard: every doubt platform-wide, optionally filtered by status -- distinct
  // from the author-scoped /doubts above and the expertise-matched /feed below.
  app.get<{ Querystring: { status?: DoubtStatus } }>("/admin/doubts", async (request, reply) => {
    const role = request.headers["x-user-role"];
    if (role !== "admin" && role !== "superadmin") {
      return reply.code(403).send({ error: "admin access required" });
    }
    const doubts = await doubtRepository.listAll(request.query.status);
    return reply.send(doubts);
  });

  app.get<{ Querystring: FeedQuery }>("/feed", async (request, reply) => {
    const { expertiseLevelIds, topic } = request.query;
    if (!expertiseLevelIds) {
      return reply.code(400).send({ error: "expertiseLevelIds is required" });
    }

    const status = (request.query.status ?? "open") as DoubtStatus;
    if (!VALID_STATUSES.includes(status)) {
      return reply.code(400).send({ error: "status must be one of 'open', 'resolved', 'closed'" });
    }

    const { createdAfter } = request.query;
    if (createdAfter !== undefined && Number.isNaN(new Date(createdAfter).getTime())) {
      return reply.code(400).send({ error: "createdAfter must be a valid ISO 8601 date/datetime string" });
    }

    const requestedLimit = Number(request.query.limit ?? DEFAULT_FEED_LIMIT);
    const limit = Number.isFinite(requestedLimit)
      ? Math.min(Math.max(Math.trunc(requestedLimit), MIN_FEED_LIMIT), MAX_FEED_LIMIT)
      : DEFAULT_FEED_LIMIT;

    const exactLevelIds = expertiseLevelIds
      .split(",")
      .map((id) => id.trim())
      .filter(Boolean);
    const exactLevelSet = new Set(exactLevelIds);

    const filters: FeedFilters = {};
    if (topic) filters.topic = topic;
    if (createdAfter) filters.createdAfter = createdAfter;

    const cacheKey = buildFeedCacheKey(exactLevelIds, status, filters, limit);
    const cached = await feedCache.get(cacheKey);
    if (cached) {
      request.log.debug({ cacheKey }, "feed cache hit");
      return reply.send(cached);
    }
    request.log.debug({ cacheKey }, "feed cache miss");

    // a doubt is an exact match if ANY of its expertiseLevelIds intersects the viewer's set
    const exactDoubts = await doubtRepository.listByLevels(exactLevelIds, status, filters);
    const exactIds = new Set(exactDoubts.map((d) => d.id));
    const exactTagged = exactDoubts.map((d) => ({ ...d, matchType: "exact" as const }));

    // related expansion is best-effort -- matching service being down degrades to exact-only,
    // per MATCHING_SERVICE.md's documented fallback contract
    const relatedLevelIds = new Set<string>();
    for (const levelId of exactLevelIds) {
      try {
        const related = await matchingClient.getRelatedLevelIds(levelId, limit);
        for (const id of related) {
          if (!exactLevelSet.has(id)) relatedLevelIds.add(id);
        }
      } catch (err) {
        request.log.warn({ levelId, err }, "matching client threw, skipping related expansion for this level");
      }
    }

    // a doubt not already an exact match is a related match if ANY of its expertiseLevelIds
    // falls in the related-expansion set
    let relatedTagged: FeedEntry[] = [];
    if (relatedLevelIds.size > 0) {
      const relatedDoubts = await doubtRepository.listByLevels(Array.from(relatedLevelIds), status, filters);
      relatedTagged = relatedDoubts.filter((d) => !exactIds.has(d.id)).map(tagRelated);
    }

    const feed = [...exactTagged, ...relatedTagged].slice(0, limit);
    request.log.info({ exactCount: exactTagged.length, relatedCount: relatedTagged.length }, "feed built");

    await feedCache.set(cacheKey, feed, FEED_CACHE_TTL_SECONDS);

    return reply.send(feed);
  });

  function tagRelated(doubt: Doubt): FeedEntry {
    return { ...doubt, matchType: "related" as const };
  }

  return app;
}

// deterministic key from every input that affects the result, so distinct queries never
// collide in the shared cache
function buildFeedCacheKey(
  expertiseLevelIds: string[],
  status: DoubtStatus,
  filters: FeedFilters,
  limit: number,
): string {
  const sortedLevelIds = [...expertiseLevelIds].sort().join(",");
  const topic = filters.topic ?? "";
  const createdAfter = filters.createdAfter ?? "";
  return `feed:v1:${sortedLevelIds}:${status}:${topic}:${createdAfter}:${limit}`;
}
