// Actual settings/components/store in Chromium; mocked Tauri IPC, no upstream requests.
import assert from "node:assert/strict";
import { access, mkdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { allocLoopbackPort } from "./fixtures/vite-port.mjs";
import { chromium } from "playwright-core";

const root = resolve(process.env.NETWORK_SETTINGS_ROOT || resolve(dirname(fileURLToPath(import.meta.url)), ".."));
const expectMissing = process.argv.includes("--expect-missing");
const connectionGroupLabel = expectMissing ? "网络设置" : "网络与安全设置";
const output = join(root, "test-results", "network-settings", new Date().toISOString().replace(/[:.]/g, "-"));
await mkdir(output, { recursive: true });
const report = { environment: "Actual Settings/LinePicker/ProxySettings/store, Chromium, mocked IPC", passed: [], errors: [], external: [] };
let vite, browser;
try {
  vite = await createServer({ root, server: { host: "127.0.0.1", port: await allocLoopbackPort(), strictPort: false } });
  await vite.listen();
  const origin = vite.resolvedUrls.local[0];
  let executablePath = process.env.BROWSER_EXECUTABLE;
  if (!executablePath) {
    for (const candidate of ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"]) {
      if (await access(candidate).then(() => true, () => false)) { executablePath = candidate; break; }
    }
  }
  browser = await chromium.launch({ headless: true, executablePath });
  async function open({ mobile = false, theme = "dark", width = 375, height = 812, group = "network" } = {}) {
    const context = await browser.newContext({ viewport: mobile ? { width, height } : { width: 1280, height: 900 }, reducedMotion: "reduce",
      ...(mobile ? { userAgent: "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36" } : {}) });
    const page = await context.newPage();
    page.on("pageerror", error => report.errors.push(error.message));
    await page.route("**/*", route => {
      if (new URL(route.request().url()).origin === new URL(origin).origin) return route.continue();
      report.external.push(route.request().url()); return route.abort();
    });
    await page.addInitScript(({ theme }) => {
      localStorage.setItem("hghubx_auto_line", "off");
      localStorage.setItem("hghubx_theme", theme);
      const MAIN = "https://main.fixture.invalid";
      const user = { id: 9, username: "fixture-user", nickname: "示例用户", avatar: "", avatar_color: "#63748b" };
      const interactions = { like_video_ids: [], favorite_video_ids: [], follow_user_ids: [],
        like_video_episodes: [], like_post_ids: [], favorite_post_ids: [] };
      const fixture = { base: MAIN, custom: false, loggedIn: true, calls: [], unknown: [], proxyChanges: 0, lineChanges: 0,
        failState: false, failSave: false, holdTest: false, releaseTest: null,
        proxy: { mode: "system", url: "", effective: null, system_proxy: false, env_proxy: false } };
      window.addEventListener("hg:proxy-changed", () => fixture.proxyChanges++);
      window.addEventListener("hg:line-changed", () => fixture.lineChanges++);
      Object.assign(window, { isTauri: true, networkSettingsFixture: fixture, __TAURI_INTERNALS__: { async invoke(command, args = {}) {
        fixture.calls.push({ command, args });
        if (command === "app_boot") return { strict_security: true, base: fixture.base, logged_in: fixture.loggedIn, user: fixture.loggedIn ? user : null };
        if (command === "source_state") return {
          activeSourceId: "fixture-source",
          allowUntrusted: true,
          sources: [{
            id: "fixture-source",
            name: "Fixture Source",
            version: "1.0.0",
            description: "Settings fixture source",
            author: "Fixture",
            apiVersion: "1",
            runtimeKind: "quickjs",
            origins: [MAIN, "https://published.fixture.invalid"],
            capabilities: {
              home: true,
              search: true,
              catalog: { categories: true, tags: true, rankings: true, authors: true },
              detail: { episodes: true, related: true, comments: true },
              playback: { hls: true, mp4: true, subtitles: true },
              posts: true,
              account: true,
              lines: true,
            },
            updateUrls: [],
            signature: { status: "unsigned", keyId: "", fingerprint: "" },
            installedAt: 0,
            active: true,
          }],
        };
        if (command === "tv_peer_list" || command === "lan_list_peers" || command === "lan_discover_refresh" || command === "lan_unpair_peer" || command === "source_cookie_list_all") return [];
        if (command === "lan_get_config") return { deviceId: "settings-fixture", deviceName: "Fixture Device", allowBackground: false };
        if (command === "lan_session_update_config") return { deviceId: "settings-fixture", deviceName: args.deviceName || "Fixture Device", allowBackground: Boolean(args.allowBackground) };
        if (command === "lan_session_start") {
          return {
            deviceId: "settings-fixture",
            deviceName: args.deviceName || "Fixture Device",
            deviceKind: args.deviceKind || "desktop",
            edition: args.edition || "standard",
            discoverable: Boolean(args.discoverable),
            allowBackground: Boolean(args.allowBackground),
            ip: "192.168.1.20",
            ips: ["192.168.1.20"],
            port: 17656,
            qrUrl: "http://192.168.1.20:17656/?t=fixture-token&v=2",
            pairCode: "1234",
            expiresInSec: 600,
            localNetworkError: null,
          };
        }
        if (command === "lan_session_stop" || command === "lan_update_local_snapshot" || command === "lan_connect_cancel" || command === "lan_respond_request" || command === "lan_disconnect") return null;
        if (command === "lan_send_handoff") return { ok: true, sourceInstalled: true };
        if (command === "cache_stats") return { usedBytes: 0, memoryBytes: 0, diskBytes: 0, limitBytes: 134217728, limitMb: 128, unlimited: false, imageCount: 0, segmentCount: 0, playlistCount: 0 };
        if (command === "cache_set_limit") return { usedBytes: 0, memoryBytes: 0, diskBytes: 0, limitBytes: args.limitMb === 0 ? 0 : (args.limitMb || 128) * 1024 * 1024, limitMb: args.limitMb ?? 128, unlimited: args.limitMb === 0, imageCount: 0, segmentCount: 0, playlistCount: 0 };
        if (command === "cache_clear") return { webCache: true, platform: "linux", freedBytes: 0, remainingBytes: 0 };
        if (command === "api_me") return { user, interactions, origin: fixture.base };
        if (command === "api_account_history") return { items: [], pagination: { page: args.page, pages: 1, size: args.size, total: 0 } };
        if (command === "debug_log" || command === "playback_log_write" || command === "line_cancel" || command === "sync_app_theme" || command === "browser_verify_focus" || command === "browser_verify_cancel" || command === "browser_verify_confirm" || command === "browser_verify_reload" || command === "browser_verify_bounds" || command === "desktop_portrait_enter" || command === "desktop_portrait_capture_dock" || command === "desktop_portrait_exit" || command === "desktop_mini_pip_enter" || command === "desktop_mini_pip_capture" || command === "desktop_mini_pip_exit") return;
        if (command === "i18n_fetch_registry") return { revision: 1, packs: [] };
        if (command === "i18n_list_installed") return [];
        if (command === "playback_log_status") return { enabled: false, path: "fixture.log", error: null };
        if (command === "line_state") return { base: fixture.base, custom: fixture.custom, default: MAIN, fixed: [{ name: "固定线路", url: MAIN }] };
        if (command === "line_mirrors") return { source: "fixture", recommended: [], items: [{ url: "https://published.fixture.invalid" }] };
        if (command === "line_custom_set" || command === "line_reset" || command === "line_set") {
          const next = command === "line_reset" ? MAIN : args.url;
          const custom = command === "line_custom_set" && next !== MAIN;
          // Rust contract: custom sites never rebase (always clear); trusted↔trusted
          // (fixed main / published mirror) rebases and keeps the login.
          const trusted = url => url === MAIN || url === "https://published.fixture.invalid";
          if (next !== fixture.base && (custom || fixture.custom || !trusted(next))) fixture.loggedIn = false;
          fixture.base = next; fixture.custom = custom;
          return command === "line_set" ? fixture.base : { base: fixture.base, custom: fixture.custom };
        }
        if (command === "proxy_state") {
          if (fixture.failState) throw "fixture: 代理读取失败";
          return { ...fixture.proxy };
        }
        if (command === "proxy_set") {
          if (fixture.failSave) throw "fixture: 保存失败，已保持原配置";
          fixture.proxy = { ...fixture.proxy, mode: args.mode, url: args.url || fixture.proxy.url,
            effective: args.mode === "custom" ? "http://127.0.0.1:7890" : null };
          return { ...fixture.proxy };
        }
        if (command === "proxy_test") {
          if (fixture.holdTest) await new Promise(resolve => { fixture.releaseTest = resolve; });
          return { ok: true, status: 200, ms: 42, via: "fixture" };
        }
        fixture.unknown.push(command);
        throw new Error(`Unexpected IPC: ${command}`);
      } } });
    }, { theme });
    await page.goto(`${origin}tests/line-selection.html`);
    await page.waitForFunction(() => window.lineSelectionSnapshot?.ready);
    const targetGroup = expectMissing
      ? page.getByRole("button", { name: connectionGroupLabel, exact: true })
      : page.locator(`#settings-title-${group}`);
    // Historical baselines can predate the collapsible settings groups.
    if (!expectMissing || await targetGroup.count()) {
      await targetGroup.waitFor();
      if (mobile || expectMissing) {
        assert.equal(await targetGroup.getAttribute("aria-expanded"), "false");
        await targetGroup.click();
        assert.equal(await targetGroup.getAttribute("aria-expanded"), "true");
      } else {
        assert.notEqual(await targetGroup.getAttribute("aria-current"), "location");
        await targetGroup.click();
        assert.equal(await targetGroup.getAttribute("aria-current"), "location");
      }
    }
    return { page, context };
  }
  const calls = (page, command) => page.evaluate(command => window.networkSettingsFixture.calls.filter(row => row.command === command), command);
  const row = (page, name) => page.getByRole("button").filter({ has: page.getByText(name, { exact: true }) });
  const openLinePicker = page => row(page, expectMissing ? "播放源" : "播放线路").click();

  if (expectMissing) {
    const { page, context } = await open();
    assert.equal(await row(page, "代理访问").count(), 0);
    await openLinePicker(page);
    const dialog = page.getByRole("dialog", { name: "选择播放源" });
    await dialog.getByRole("button").filter({ hasText: "固定线路" }).waitFor();
    assert.equal(await dialog.getByRole("textbox", { name: "镜像地址" }).count(), 0);
    report.passed.push("BASELINE: proxy settings and custom mirror form absent; existing line picker remains usable");
    assert.deepEqual(await page.evaluate(() => window.networkSettingsFixture.unknown), []);
    await context.close();
  } else {
  {
    const { page, context } = await open({ group: "sources" });
    await openLinePicker(page);
    const dialog = page.getByRole("dialog", { name: "选择播放线路" });
    const input = dialog.getByRole("textbox", { name: "镜像地址" });
    await input.fill("http://bad.fixture.invalid/path");
    await dialog.getByRole("button", { name: "保存镜像" }).click();
    await dialog.getByRole("alert").waitFor();
    assert.equal((await calls(page, "line_custom_set")).length, 0);
    await input.fill("https://custom.fixture.invalid");
    await dialog.getByRole("button", { name: "保存镜像" }).click();
    await page.waitForFunction(() => window.networkSettingsFixture.custom && window.lineSelectionSnapshot.lineEpoch > 0);
    assert.equal(await page.evaluate(() => window.lineSelectionControls.autoLineEnabled()), false);
    assert.equal(await page.evaluate(() => window.lineSelectionSnapshot.user), null);
    assert.equal(await input.inputValue(), "https://custom.fixture.invalid");
    await dialog.getByRole("button", { name: "恢复默认" }).click();
    await page.waitForFunction(() => window.networkSettingsFixture.base === "https://main.fixture.invalid");
    assert.equal(await input.inputValue(), "");
    assert.equal((await calls(page, "line_reset")).length, 1);
    report.passed.push("Custom HTTPS validation, saved line reflected, manual mode persists, cross-origin user cleared, reset restores main; existing published rows retained");
    assert.deepEqual(await page.evaluate(() => window.networkSettingsFixture.unknown), []);
    await context.close();
  }
  {
    const { page, context } = await open({ group: "sources" });
    await page.evaluate(() => {
      window.networkSettingsFixture.base = "https://custom.fixture.invalid";
      window.networkSettingsFixture.custom = true;
    });
    await openLinePicker(page);
    const dialog = page.getByRole("dialog", { name: "选择播放线路" });
    const input = dialog.getByRole("textbox", { name: "镜像地址" });
    await page.waitForFunction(() => document.querySelector("#custom-line-address")?.value === "https://custom.fixture.invalid");
    await dialog.getByRole("button", { name: "保存镜像" }).click();
    await page.waitForFunction(() => window.networkSettingsFixture.lineChanges === 1);
    await page.waitForFunction(() => window.lineSelectionSnapshot.user?.id === 9);
    assert.equal(await page.evaluate(() => window.lineSelectionSnapshot.user?.id), 9);
    await dialog.getByRole("button", { name: "关闭", exact: true }).click();
    await openLinePicker(page);
    await page.waitForFunction(() => document.querySelector("#custom-line-address")?.value === "https://custom.fixture.invalid");
    assert.equal(await input.inputValue(), "https://custom.fixture.invalid");
    report.passed.push("Saved custom address fills the form after reopen; saving unchanged origin preserves login");
    assert.deepEqual(await page.evaluate(() => window.networkSettingsFixture.unknown), []);
    await context.close();
  }
  {
    const { page, context } = await open();
    await page.evaluate(() => { window.networkSettingsFixture.failState = true; });
    await row(page, "代理访问").click();
    const dialog = page.getByRole("dialog", { name: "代理访问" });
    await dialog.getByRole("alert").waitFor();
    assert.equal(await dialog.getByRole("button", { name: "保存代理" }).isDisabled(), true);
    assert.equal(await dialog.getByRole("button", { name: "测试连接" }).isDisabled(), true);
    await page.evaluate(() => { window.networkSettingsFixture.failState = false; });
    await dialog.getByRole("button", { name: "重新读取" }).click();
    await dialog.getByRole("button", { name: "自定义", exact: true }).click();
    await dialog.getByRole("button", { name: "保存代理" }).click();
    await dialog.getByText("请填写代理地址", { exact: true }).waitFor();
    const input = dialog.getByLabel("代理地址", { exact: true });
    await input.fill("http://fixture-user:fixture-password@127.0.0.1:7890");
    assert.equal(await input.getAttribute("type"), "password");
    await page.evaluate(() => { window.networkSettingsFixture.holdTest = true; });
    await dialog.getByRole("button", { name: "测试连接" }).click();
    await page.waitForFunction(() => !!window.networkSettingsFixture.releaseTest);
    assert.equal(await input.isDisabled(), true);
    assert.equal(await dialog.getByRole("button", { name: "保存代理" }).isDisabled(), true);
    await page.evaluate(() => { window.networkSettingsFixture.releaseTest(); });
    await dialog.getByText("可用 · 42ms", { exact: true }).waitFor();
    await input.fill("http://127.0.0.1:7890");
    assert.equal(await dialog.getByText("可用 · 42ms", { exact: true }).count(), 0);
    await page.evaluate(() => { window.networkSettingsFixture.failSave = true; });
    await dialog.getByRole("button", { name: "保存代理" }).click();
    await dialog.getByText("fixture: 保存失败，已保持原配置", { exact: true }).waitFor();
    assert.equal(await input.inputValue(), "http://127.0.0.1:7890");
    assert.equal(await page.evaluate(() => window.networkSettingsFixture.proxy.mode), "system");
    await page.evaluate(() => { window.networkSettingsFixture.failSave = false; });
    await dialog.getByRole("button", { name: "保存代理" }).click();
    await dialog.waitFor({ state: "hidden" });
    assert.equal(await page.evaluate(() => window.networkSettingsFixture.proxyChanges), 1);
    assert.equal(await page.evaluate(() => window.networkSettingsFixture.lineChanges), 0);
    await page.waitForFunction(() => window.lineSelectionSnapshot.lineEpoch > 0);
    await page.waitForFunction(() => window.lineSelectionSnapshot.user?.id === 9);
    assert.equal(await page.evaluate(() => window.lineSelectionSnapshot.user?.id), 9);
    report.passed.push("Proxy load failure blocks actions; retry works; address concealed; test blocks edits/save; edits clear stale result; failed save retains draft; successful save emits proxy-only event and preserves user");
    await row(page, "代理访问").click();
    await dialog.getByLabel("代理地址", { exact: true }).fill("invalid draft");
    await dialog.getByRole("button", { name: "直连", exact: true }).click();
    await dialog.getByRole("button", { name: "保存代理" }).click();
    await dialog.waitFor({ state: "hidden" });
    const saved = (await calls(page, "proxy_set")).at(-1);
    assert.deepEqual(saved.args, { mode: "off", url: "" });
    assert.equal(await page.evaluate(() => window.networkSettingsFixture.proxy.url), "http://127.0.0.1:7890");
    report.passed.push("Switching to direct ignores an invalid unsaved custom draft and retains the previously saved custom address");
    assert.deepEqual(await page.evaluate(() => window.networkSettingsFixture.unknown), []);
    await context.close();
  }
  {
    const { page, context } = await open();
    await row(page, "代理访问").click();
    const dialog = page.getByRole("dialog", { name: "代理访问" });
    await page.evaluate(() => { window.networkSettingsFixture.holdTest = true; });
    await dialog.getByRole("button", { name: "测试连接" }).click();
    await page.waitForFunction(() => !!window.networkSettingsFixture.releaseTest);
    await page.evaluate(() => { window.dispatchEvent(new Event("hg:line-changed")); window.networkSettingsFixture.releaseTest(); });
    await dialog.getByText("线路已更新，请重新检测当前线路", { exact: true }).waitFor();
    assert.equal(await dialog.getByText("可用 · 42ms", { exact: true }).count(), 0);
    report.passed.push("Line changes while proxy test is pending discard the result for the former destination");
    assert.deepEqual(await page.evaluate(() => window.networkSettingsFixture.unknown), []);
    await context.close();
  }
  for (const options of [{ mobile: true, theme: "dark" }, { mobile: true, theme: "light" }, { mobile: true, theme: "dark", width: 812, height: 375 }]) {
    const { page, context } = await open(options);
    await row(page, "代理访问").click();
    const dialog = page.getByRole("dialog", { name: "代理访问" });
    await dialog.getByRole("button", { name: "自定义", exact: true }).click();
    await dialog.getByLabel("代理地址", { exact: true }).fill("https://proxy-with-a-long-host-name.fixture.invalid:8443");
    await dialog.getByRole("button", { name: "显示地址" }).click();
    const widths = await dialog.evaluate(node => ({ width: node.clientWidth, scroll: node.scrollWidth }));
    assert(widths.scroll <= widths.width + 1, JSON.stringify(widths));
    await dialog.getByRole("button", { name: "保存代理" }).scrollIntoViewIfNeeded();
    const box = await dialog.getByRole("button", { name: "保存代理" }).boundingBox();
    assert(box.height >= 44 && box.x >= 0 && box.x + box.width <= (options.width || 375));
    await page.screenshot({ path: join(output, `proxy-${options.theme}-${options.width || 375}.png`), fullPage: true, animations: "disabled" });
    report.passed.push(`Proxy form fits ${options.width || 375}x${options.height || 812} ${options.theme}; long address, reduced motion, scrollable actions and touch targets`);
    assert.deepEqual(await page.evaluate(() => window.networkSettingsFixture.unknown), []);
    await context.close();
  }
  {
    const context = await browser.newContext();
    const page = await context.newPage();
    page.on("pageerror", error => report.errors.push(error.message));
    await page.route("**/*", route => {
      const target = new URL(route.request().url());
      if (target.origin === new URL(origin).origin) return route.continue();
      // html-security.ts rewrites article <img> to the local media loopback (127.0.0.1:17650/img or hg.localhost/img).
      const isLocalImgProxy = (target.origin === "http://127.0.0.1:17650" || target.hostname === "hg.localhost") && target.pathname === "/img";
      if (!isLocalImgProxy) report.external.push(route.request().url());
      return route.abort();
    });
    for (const [label, path] of [["HTML sanitizer & SSRF link policy", "tests/html-security.html"], ["Strict security boot & persistence", "tests/security-settings.html"]]) {
      await page.goto(`${origin}${path}`);
      await page.waitForFunction(() => (document.querySelector("#results")?.textContent || "").trim().startsWith("{"));
      const parsed = JSON.parse(await page.locator("#results").innerText());
      assert.equal(parsed.failed, 0, `${label}: ${JSON.stringify(parsed)}`);
      assert(parsed.passed > 0, `${label}: expected passing checks`);
      report.passed.push(`${label}: ${parsed.passed} passed`);
    }
    await context.close();
  }
  }
  assert.deepEqual(report.errors, []);
  assert.deepEqual(report.external, []);
  console.log(expectMissing ? "BASELINE: proxy settings and custom mirror form absent; existing line picker usable; exit=0" : `PASS: ${report.passed.length} network-settings interaction/layout scenarios; no external requests`);
} catch (error) {
  report.error = String(error.stack || error);
  console.error(report.error); process.exitCode = 1;
} finally {
  await writeFile(join(output, "report.json"), JSON.stringify(report, null, 2));
  await browser?.close(); await vite?.close();
  console.log(`Artifacts: ${output}`);
}
