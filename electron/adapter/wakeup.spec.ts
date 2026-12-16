// @vitest-environment node
import { it, expect, vi, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WakeupLedger, wakeupWindow } from "./wakeup";
import { QQOfficialAdapter } from "./qqofficial-adapter";

const dirs: string[] = [];
function root() {
  const dir = mkdtempSync(join(tmpdir(), "kirari-wakeup-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  vi.unstubAllGlobals();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it("北京时间自然日划分四个窗口，同日再互动不重置，重启保留记录", () => {
  const dir = root();
  const at = Date.parse("2026-01-01T23:59:00+08:00");
  const next = at + 60000;
  const day = 86400000;
  const a = new WakeupLedger(dir, "app", "owner");
  expect(a.available(at)).toBeUndefined();
  a.observe(at, at);
  expect(a.claim(at, at)).toBe(true);
  a.observe(at + 1, at + 1);
  const b = new WakeupLedger(dir, "app", "owner");
  expect(b.available(at + 2)).toBeUndefined();
  expect(b.available(next)?.window).toBe(1);
  expect(b.claim(at + 1, next)).toBe(true);
  expect(a.available(next + day)).toBeUndefined();
  expect(wakeupWindow(at, next + 2 * day)).toBe(2);
  expect(wakeupWindow(at, next + 6 * day)).toBe(3);
  expect(wakeupWindow(at, next + 29 * day)).toBe(-1);
  expect(new WakeupLedger(dir, "app", "other").available(next)).toBeUndefined();
});

it("仅主人私聊开启召回，投递前复核，并发超时后禁止重复下发", async () => {
  const bot: any = new QQOfficialAdapter({ type: "qqofficial", ownerAccount: "owner",
    config: { appId: "test-wakeup", wakeup: true } } as any);
  bot.wakeupRoot = root();
  bot.fetchAccessToken = async () => "fake";
  bot.handleEvent("READY", {});
  const event = (id: string, user: string, group = false) => bot.handleEvent(
    group ? "GROUP_AT_MESSAGE_CREATE" : "C2C_MESSAGE_CREATE",
    { id, content: "hello", author: { id: user, user_openid: user, member_openid: user }, group_openid: "g" });
  event("1", "guest");
  event("2", "owner", true);
  const prepare = (ok = true) => bot.prepareWakeup("owner", "hello", () => ok);
  expect(prepare()).toBeUndefined();
  event("3", "owner");
  const fetcher = vi.fn(async (_url: string, _opts: RequestInit) => { throw Error("timeout"); });
  vi.stubGlobal("fetch", fetcher);
  await expect(prepare(false)()).rejects.toThrow("窗口");
  expect(fetcher).not.toHaveBeenCalled();
  const first = prepare(), second = prepare();
  await Promise.allSettled([first(), second()]);
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(JSON.parse(String(fetcher.mock.calls[0][1].body))).toEqual({ content: "hello", msg_type: 0, is_wakeup: true });
  expect(prepare()).toBeUndefined();
});
