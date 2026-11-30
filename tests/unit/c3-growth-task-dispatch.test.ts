import { beforeEach, describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => ({
  priorEvents: [] as Array<{ id: string; detail: unknown }>,
  suppressed: false,
  sentToday: 0,
}));

vi.mock("../../server/db", () => ({
  db: {
    select: (cols?: Record<string, unknown>) => ({
      from: () => ({
        where: () =>
          Promise.resolve(cols && "n" in cols ? [{ n: hoisted.sentToday }] : hoisted.priorEvents),
      }),
    }),
  },
}));
vi.mock("../../server/services/growth/prospect-suppression", () => ({
  isSuppressed: async () => hoisted.suppressed,
}));

import {
  canDispatch,
  isQuietTime,
  readDispatchConfig,
} from "../../server/services/growth/task-dispatch";

const task = { id: "t1", businessKey: "lifecycle:setup_24h:c1" };
// Wednesday 2027-03-10 11:00 Dubai: outside quiet hours.
const OPEN_HOURS = new Date("2027-03-10T11:00:00+04:00");
const authorized = readDispatchConfig({
  GROWTH_SENDING_AUTHORIZED_CHANNELS: "email,whatsapp",
  GROWTH_DAILY_SEND_CAP: "100",
});
const recipient = { email: "x@example.com" };

beforeEach(() => {
  hoisted.priorEvents = [];
  hoisted.suppressed = false;
  hoisted.sentToday = 0;
});

describe("[C3] dispatch gate configuration", () => {
  it("defaults to nothing authorized, 21:00-08:00 and quiet weekends", () => {
    const cfg = readDispatchConfig({});
    expect(cfg.authorizedChannels).toEqual([]);
    expect([cfg.quietStartMin, cfg.quietEndMin]).toEqual([21 * 60, 8 * 60]);
    expect(cfg.quietWeekends).toBe(true);
  });

  it("ignores unknown channels and falls back to the default window on malformed input", () => {
    const cfg = readDispatchConfig({
      GROWTH_SENDING_AUTHORIZED_CHANNELS: "Email, fax,sms",
      GROWTH_QUIET_HOURS: "nonsense",
    });
    expect(cfg.authorizedChannels).toEqual(["email", "sms"]);
    expect([cfg.quietStartMin, cfg.quietEndMin]).toEqual([21 * 60, 8 * 60]);
    expect(readDispatchConfig({ GROWTH_QUIET_HOURS: "10:00-10:00" }).quietStartMin).toBe(21 * 60);
  });

  it("quiet hours wrap midnight, use Dubai time and cover the weekend", () => {
    const cfg = readDispatchConfig({});
    expect(isQuietTime(new Date("2027-03-10T20:59:00+04:00"), cfg)).toBe(false);
    expect(isQuietTime(new Date("2027-03-10T21:00:00+04:00"), cfg)).toBe(true);
    expect(isQuietTime(new Date("2027-03-10T07:59:00+04:00"), cfg)).toBe(true);
    expect(isQuietTime(new Date("2027-03-10T08:00:00+04:00"), cfg)).toBe(false);
    // 17:30 UTC is 21:30 Dubai.
    expect(isQuietTime(new Date("2027-03-10T17:30:00Z"), cfg)).toBe(true);
    expect(isQuietTime(new Date("2027-03-13T12:00:00+04:00"), cfg)).toBe(true); // Saturday noon
    expect(isQuietTime(new Date("2027-03-14T12:00:00+04:00"), cfg)).toBe(true); // Sunday noon
    const weekdaysOnly = readDispatchConfig({ GROWTH_QUIET_WEEKENDS: "false" });
    expect(isQuietTime(new Date("2027-03-13T12:00:00+04:00"), weekdaysOnly)).toBe(false);
  });

  it("honours a configured window", () => {
    const cfg = readDispatchConfig({ GROWTH_QUIET_HOURS: "18:30-09:00" });
    expect(isQuietTime(new Date("2027-03-10T18:29:00+04:00"), cfg)).toBe(false);
    expect(isQuietTime(new Date("2027-03-10T18:30:00+04:00"), cfg)).toBe(true);
    expect(isQuietTime(new Date("2027-03-10T08:59:00+04:00"), cfg)).toBe(true);
  });
});

describe("[C3] canDispatch blocks", () => {
  it("blocks every channel with SENDING_NOT_AUTHORIZED by default, even in open hours", async () => {
    for (const channel of ["email", "whatsapp", "sms"] as const) {
      const d = await canDispatch(task, channel, {
        now: OPEN_HOURS,
        config: readDispatchConfig({}),
      });
      expect(d).toMatchObject({ allowed: false, code: "SENDING_NOT_AUTHORIZED" });
    }
  });

  it("authorization is per channel", async () => {
    const d = await canDispatch(task, "sms", { now: OPEN_HOURS, config: authorized });
    expect(d).toMatchObject({ allowed: false, code: "SENDING_NOT_AUTHORIZED" });
  });

  it("blocks inside quiet hours even when authorized", async () => {
    const d = await canDispatch(task, "email", {
      now: new Date("2027-03-10T22:00:00+04:00"),
      config: authorized,
    });
    expect(d).toMatchObject({ allowed: false, code: "QUIET_HOURS" });
  });

  it("blocks a second dispatch of the same business key on the same channel only", async () => {
    hoisted.priorEvents = [{ id: "e1", detail: { channel: "email" } }];
    const again = await canDispatch(task, "email", { now: OPEN_HOURS, config: authorized });
    expect(again).toMatchObject({ allowed: false, code: "DUPLICATE_DISPATCH" });
    const other = await canDispatch(task, "whatsapp", { now: OPEN_HOURS, config: authorized });
    expect(other).toEqual({ allowed: true });
  });

  it("blocks a suppressed recipient", async () => {
    hoisted.suppressed = true;
    const d = await canDispatch(task, "email", { now: OPEN_HOURS, config: authorized, recipient });
    expect(d).toMatchObject({ allowed: false, code: "RECIPIENT_SUPPRESSED" });
  });

  it("allows only when authorized, outside quiet hours, not a duplicate and not suppressed", async () => {
    const d = await canDispatch(task, "email", { now: OPEN_HOURS, config: authorized, recipient });
    expect(d).toEqual({ allowed: true });
  });

  it("checks in order: authorization, quiet hours, duplicates, suppression", async () => {
    hoisted.priorEvents = [{ id: "e1", detail: { channel: "email" } }];
    hoisted.suppressed = true;
    const night = new Date("2027-03-10T23:00:00+04:00");
    const none = readDispatchConfig({});
    expect(await canDispatch(task, "email", { now: night, config: none })).toMatchObject({
      code: "SENDING_NOT_AUTHORIZED",
    });
    expect(
      await canDispatch(task, "email", { now: night, config: authorized, recipient })
    ).toMatchObject({ code: "QUIET_HOURS" });
    expect(
      await canDispatch(task, "email", { now: OPEN_HOURS, config: authorized, recipient })
    ).toMatchObject({ code: "DUPLICATE_DISPATCH" });
  });
});

describe("[T-034] operator daily send cap", () => {
  it("defaults to 0 and treats malformed or negative values as 0", () => {
    expect(readDispatchConfig({}).dailySendCap).toBe(0);
    for (const v of ["-5", "abc", "1.5", "", " "]) {
      expect(readDispatchConfig({ GROWTH_DAILY_SEND_CAP: v }).dailySendCap).toBe(0);
    }
    expect(readDispatchConfig({ GROWTH_DAILY_SEND_CAP: " 25 " }).dailySendCap).toBe(25);
  });

  it("cap 0 blocks an otherwise fully allowed send, with a clear reason", async () => {
    const cfg = readDispatchConfig({ GROWTH_SENDING_AUTHORIZED_CHANNELS: "email" });
    const d = await canDispatch(task, "email", { now: OPEN_HOURS, config: cfg, recipient });
    expect(d).toMatchObject({ allowed: false, code: "DAILY_CAP_REACHED" });
    expect(d.allowed === false && d.reason).toMatch(/cap is 0/);
  });

  it("cap N allows while under N and holds the rest once N have gone out today", async () => {
    const cfg = readDispatchConfig({
      GROWTH_SENDING_AUTHORIZED_CHANNELS: "email",
      GROWTH_DAILY_SEND_CAP: "3",
    });
    for (const sent of [0, 1, 2]) {
      hoisted.sentToday = sent;
      expect(await canDispatch(task, "email", { now: OPEN_HOURS, config: cfg })).toEqual({
        allowed: true,
      });
    }
    for (const sent of [3, 4]) {
      hoisted.sentToday = sent;
      expect(await canDispatch(task, "email", { now: OPEN_HOURS, config: cfg })).toMatchObject({
        allowed: false,
        code: "DAILY_CAP_REACHED",
      });
    }
  });

  it("earlier gate failures still win over the cap", async () => {
    const cfg = readDispatchConfig({ GROWTH_SENDING_AUTHORIZED_CHANNELS: "email" });
    const night = new Date("2027-03-10T23:00:00+04:00");
    expect(await canDispatch(task, "email", { now: night, config: cfg })).toMatchObject({
      code: "QUIET_HOURS",
    });
  });
});
