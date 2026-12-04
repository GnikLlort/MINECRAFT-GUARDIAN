import { z } from "zod";
import { AppError, NotFoundError } from "@guardian/shared";
import {
  guard,
  handle,
  isResponse,
  json,
  queryInt,
  queryString,
  readJson,
  parseUuid,
  type RouteDeps,
} from "../http.js";

/** `GET /api/minecraft/servers?page=` */
export function handleListServers(request: Request, deps: RouteDeps): Promise<Response> {
  return handle(deps, async () => {
    const guarded = await guard(request, deps, { permission: "minecraft.view" });
    if (isResponse(guarded)) return guarded;
    const url = new URL(request.url);
    const result = await deps.services.monitor.listServers({
      enabledOnly: url.searchParams.get("enabled") === "true",
      page: queryInt(url, "page", 1, 1, 1000),
      pageSize: queryInt(url, "pageSize", 50, 1, 100),
    });
    return json(result);
  });
}

const createSchema = z.object({
  name: z.string().min(2).max(64),
  edition: z.enum(["java", "bedrock"]),
  address: z.string().min(1).max(253),
  port: z.number().int().min(1).max(65_535).optional(),
  transport: z.enum(["auto", "tcp", "raknet", "nethernet"]).optional(),
  enabled: z.boolean().optional(),
  pollingIntervalSeconds: z.number().int().min(15).max(86_400).optional(),
  timeoutMs: z.number().int().min(500).max(30_000).optional(),
  failuresBeforeOffline: z.number().int().min(1).max(20).optional(),
  successesBeforeOnline: z.number().int().min(1).max(20).optional(),
  notificationChannelId: z.union([z.string().regex(/^\d{17,20}$/), z.null()]).optional(),
  notifyOnOffline: z.boolean().optional(),
  notifyOnRecovery: z.boolean().optional(),
});

/** `POST /api/minecraft/servers` */
export function handleCreateServer(request: Request, deps: RouteDeps): Promise<Response> {
  return handle(deps, async () => {
    const guarded = await guard(request, deps, { permission: "minecraft.manage", mutation: true });
    if (isResponse(guarded)) return guarded;
    const body = await readJson(request, createSchema);
    const server = await deps.services.monitor.createServer(body, guarded.session.discordId);
    return json({ server }, { status: 201 });
  });
}

/** `GET /api/minecraft/servers/[id]` — server, recent checks and open incidents. */
export function handleGetServer(request: Request, deps: RouteDeps, id: string): Promise<Response> {
  return handle(deps, async () => {
    const guarded = await guard(request, deps, { permission: "minecraft.view" });
    if (isResponse(guarded)) return guarded;
    const serverId = parseUuid(id);
    const { monitor } = deps.services;
    const server = await monitor.getServer(serverId);
    const [checks, incidents, windows] = await Promise.all([
      monitor.listChecks({ serverId, page: 1, pageSize: 20 }),
      monitor.listIncidents({ serverId, page: 1, pageSize: 10 }),
      monitor.listMaintenanceWindows({ serverId, page: 1, pageSize: 10 }),
    ]);
    return json({
      server,
      checks: checks.items,
      incidents: incidents.items,
      maintenanceWindows: windows.items,
    });
  });
}

const updateSchema = createSchema.partial();

/** `PATCH /api/minecraft/servers/[id]` */
export function handleUpdateServer(request: Request, deps: RouteDeps, id: string): Promise<Response> {
  return handle(deps, async () => {
    const guarded = await guard(request, deps, { permission: "minecraft.manage", mutation: true });
    if (isResponse(guarded)) return guarded;
    const serverId = parseUuid(id);
    const body = await readJson(request, updateSchema);
    const server = await deps.services.monitor.updateServer(serverId, body, guarded.session.discordId);
    return json({ server });
  });
}

/** `DELETE /api/minecraft/servers/[id]` */
export function handleDeleteServer(request: Request, deps: RouteDeps, id: string): Promise<Response> {
  return handle(deps, async () => {
    const guarded = await guard(request, deps, { permission: "minecraft.manage", mutation: true });
    if (isResponse(guarded)) return guarded;
    const serverId = parseUuid(id);
    await deps.services.monitor.deleteServer(serverId, guarded.session.discordId);
    return json({ deleted: true });
  });
}

/** `POST /api/minecraft/servers/[id]/check` — runs one check now. */
export function handleCheckServer(request: Request, deps: RouteDeps, id: string): Promise<Response> {
  return handle(deps, async () => {
    const guarded = await guard(request, deps, { permission: "minecraft.view", mutation: true });
    if (isResponse(guarded)) return guarded;
    const serverId = parseUuid(id);
    const outcome = await deps.services.monitor.checkServer(serverId);
    if (!outcome) throw new NotFoundError("That server is disabled or has been deleted");
    return json({ outcome });
  });
}

const maintenanceSchema = z.object({
  title: z.string().min(2).max(100),
  startsAt: z.coerce.date(),
  endsAt: z.coerce.date(),
  suppressNotifications: z.boolean().default(true),
});

/** `POST /api/minecraft/servers/[id]/maintenance` */
export function handleCreateMaintenance(request: Request, deps: RouteDeps, id: string): Promise<Response> {
  return handle(deps, async () => {
    const guarded = await guard(request, deps, { permission: "minecraft.manage", mutation: true });
    if (isResponse(guarded)) return guarded;
    const serverId = parseUuid(id);
    const body = await readJson(request, maintenanceSchema);
    if (body.endsAt.getTime() <= body.startsAt.getTime()) {
      throw new AppError("VALIDATION", "endsAt must be after startsAt", { expose: true });
    }
    const window = await deps.services.monitor.createMaintenanceWindow(
      serverId,
      body,
      guarded.session.discordId,
    );
    return json({ window }, { status: 201 });
  });
}

/** `GET /api/minecraft/incidents?serverId=&status=&page=` */
export function handleListIncidents(request: Request, deps: RouteDeps): Promise<Response> {
  return handle(deps, async () => {
    const guarded = await guard(request, deps, { permission: "minecraft.view" });
    if (isResponse(guarded)) return guarded;
    const url = new URL(request.url);
    const status = queryString(url, "status");
    const serverId = queryString(url, "serverId");
    if (serverId !== undefined) parseUuid(serverId);
    const result = await deps.services.monitor.listIncidents({
      serverId,
      status: status === "open" || status === "resolved" ? status : undefined,
      page: queryInt(url, "page", 1, 1, 1000),
      pageSize: queryInt(url, "pageSize", 25, 1, 100),
    });
    return json(result);
  });
}
