import { normalizeElementLocator, validateElementLocator, type ElementLocator } from "./contracts/element-locator.js";
import type { ElementObservation } from "./contracts/element-observation.js";

type Arguments = Record<string, unknown>;
type TabRef = string | number;
type PageFunction = string | ((...args: never[]) => unknown);
type CallTool = (name: string, args?: Arguments) => Promise<unknown>;
/** expect waits for the navigation or popup the action causes; tabAlias names that popup. */
type ActionOptions = { expect?: "navigation" | "popup"; timeout?: number; tabAlias?: string; submit?: boolean };
/**
 * page.find(query): role, name, text, exact, and within match as in page.locator(query);
 * pattern (string or RegExp) is the regex alternative to name/text.
 */
type FindQuery = Arguments & Pick<ElementLocator, "role" | "name" | "text" | "exact" | "within"> & {
  pattern?: string | RegExp; flags?: string; limit?: number; includeHidden?: boolean; waitForMatch?: boolean; timeout?: number;
};

const hintMap = (rows: readonly (readonly [readonly string[], string])[]): Readonly<Record<string, string>> =>
  Object.fromEntries(rows.flatMap(([keys, hint]) => keys.map(key => [key, hint])));

const QZ_HINTS = hintMap([
  [["goto", "navigate", "newPage"], "Open a page with await qz.openTab({ url, tabAlias }), or navigate a bound tab with await qz.tab(tabRef).goto(url)."],
  [["page", "pages", "tabs"], "List tabs with await qz.listTabs(), then bind one with qz.tab(tabRef)."],
  [["sleep", "wait", "waitForTimeout"], "Wait on page state with locator.wait(...), page.waitForURL(...), or page.waitForFunction(...) (timeouts are in seconds)."],
]);

const PAGE_WAIT_HINT = 'Use page.waitForLoad(), page.waitForURL(pattern), page.waitForFunction(fn, args?, { timeout }), locator.wait({ state | count }), or locator.click({ expect: "navigation" | "popup" }) (timeouts are in seconds).';
const PAGE_HINTS = hintMap([
  [["url"], "Read { url, title } from qz.openTab()/qz.listTabs(), or run await page.evaluate(() => ({ url: location.href, title: document.title }))."],
  [["content", "textContent", "innerText", "innerHTML"], "Read page text with await page.read({ limit }), or inspect DOM inside await page.evaluate(() => ...)."],
  [["reload", "goBack", "goForward"], "Navigate with await page.goto(url)."],
  [["waitForElement"], 'Use await page.locator("css:...").wait({ state: "visible", timeout: 10 }) (timeout is in seconds).'],
  [["waitForTimeout", "sleep"], "Avoid fixed millisecond sleeps; " + PAGE_WAIT_HINT],
  [["waitForNavigation", "waitForEvent", "waitForPopup"], 'Pass expect on the triggering action: await page.locator(...).click({ expect: "navigation" }) or { expect: "popup" }.'],
  [["waitForResponse", "waitForRequest"], "Wait on resulting page state with await page.waitForFunction(...), or check qz.listTools() for network tools."],
  [["type", "tap", "focus"], 'Act through a locator: await page.locator("css:...").fill(value) or .click().'],
  [["$", "$$", "$eval", "$$eval", "querySelector", "querySelectorAll"], 'Query elements with await page.find({ role, name, text }) or bind one with page.locator("css:...").'],
  [["getByPlaceholder", "getByTestId", "getByAltText", "getByTitle"], 'Use page.locator("css:...") or page.find({ tag, role, name, text }).'],
  [["frames", "frame", "frameLocator"], 'Scope queries to a container or frame with page.locator({ ..., within }) or page.find({ ..., within }).'],
  [["keyboard", "mouse"], "Use locator actions (.press(key), .click(), .hover(), .dragTo()), or check qz.listTools() for screen tools."],
  [["setViewportSize"], 'Switch viewport mode with await page.setMode("mobile" | "desktop").'],
]);

const LOCATOR_HINTS = hintMap([
  [["last", "all"], "List matches as an array with await page.find(query), or select zero-based locator.nth(index)."],
  [["filter", "locator", "getByRole", "getByText"], 'Scope a query with within: page.locator({ role, name, text, within: "css:..." }).'],
  [["textContent", "innerText", "innerHTML"], "Read element text with await locator.read({ limit }) or metadata with await locator.inspect()."],
  [["inputValue", "getAttribute", "boundingBox"], "Read element state and attributes with await locator.inspect() (or full DOM properties via page.evaluate)."],
  [["type", "clear"], 'Use await locator.fill(value) (pass "" to clear).'],
  [["tap", "focus"], "Use await locator.click(options?)."],
]);

const PASSTHROUGH_KEYS = new Set(["then", "toJSON"]);

/** Stateless script bindings. Every operation uses the host's normal tool execution path. */
export function createQzSdk(callTool: CallTool) {
  const locators = new WeakMap<object, { tabRef: TabRef; query: ElementLocator }>();
  const invalid = (message: string, hint?: string): never => {
    throw Object.assign(new TypeError(message), { code: "INVALID_ARGUMENTS", ...(hint ? { hint } : {}) });
  };
  function guard<T extends object>(
    label: string,
    target: T,
    hints: Readonly<Record<string, string>>,
    compat: Readonly<Record<string, unknown>> = {},
    fallback?: (prop: string) => string | undefined,
  ): T {
    const supported = Object.keys(target).join(", ");
    return new Proxy(Object.freeze(target), {
      get(obj, prop, receiver) {
        if (prop === Symbol.toStringTag) return label;
        if (typeof prop !== "string" || Object.hasOwn(obj, prop) || PASSTHROUGH_KEYS.has(prop) || prop in Object.prototype) {
          return Reflect.get(obj, prop, receiver);
        }
        if (Object.hasOwn(compat, prop)) return compat[prop];
        return invalid(
          `Unknown ${label} member "${prop}" (qz uses its own SDK, not Playwright).`,
          hints[prop] || fallback?.(prop) || `Supported ${label} members: ${supported}.`,
        );
      },
    });
  }
  function options(value: Arguments = {}, reserved: readonly string[] = []): Arguments {
    if (!value || typeof value !== "object" || Array.isArray(value)) return invalid("Pass an options object.");
    for (const key of reserved) {
      if (Object.hasOwn(value, key)) return invalid(`The bound SDK operation does not accept ${key}.`);
    }
    return { ...value };
  }
  function secondsOpts(value: Arguments = {}, reserved: readonly string[] = []): Arguments {
    const parsed = options(value, reserved);
    if (parsed.timeout !== undefined && (typeof parsed.timeout !== "number" || !Number.isFinite(parsed.timeout) || parsed.timeout <= 0 || parsed.timeout > 120)) {
      return invalid(
        `Wait timeout must be > 0 and <= 120 seconds (received ${String(parsed.timeout)}).`,
        "qz timeouts are in seconds (e.g. { timeout: 10 }), not milliseconds.",
      );
    }
    return parsed;
  }
  const nonEmptyString = (method: string, field: string, value: unknown): string =>
    typeof value === "string" && value.trim() ? value : invalid(`${method} requires a non-empty string ${field}.`);
  const selectChoice = (method: string, choice: unknown): string => {
    if (typeof choice === "string") return choice;
    if (choice && typeof choice === "object" && !Array.isArray(choice)) {
      const item = choice as Arguments;
      if (typeof item.value === "string") return item.value;
      if (typeof item.label === "string") return item.label;
    }
    return invalid(`${method} requires an option value string or { value | label }.`);
  };
  function serializePattern(args: Arguments, key: "pattern" | "urlPattern"): Arguments {
    const pattern = args[key];
    if (!(pattern instanceof RegExp)) return args;
    if (Object.hasOwn(args, "flags")) return invalid("Set flags on the RegExp and omit options.flags.");
    return { ...args, [key]: pattern.source, flags: pattern.flags };
  }
  function tab(input: TabRef | { tabRef: TabRef }) {
    const reference: unknown = input && typeof input === "object" && !Array.isArray(input) ? input.tabRef : input;
    if (!(typeof reference === "string" && reference.trim() || typeof reference === "number" && Number.isInteger(reference) && reference > 0)) {
      return invalid("Pass a tabRef, its alias, or a returned Tab with tabRef.");
    }
    const tabRef = reference;
    const call = (name: string, args: Arguments = {}) => callTool(name, {
      ...options(args, ["tabRef", "tabId"]), tabRef,
    });
    function locator(input: string | (ElementLocator & { css?: string })) {
      const query: ElementLocator & { css?: string } = typeof input === "string" ? { target: input } : normalizeElementLocator({ ...input });
      if (Object.hasOwn(query, "css")) {
        if (Object.hasOwn(query, "target")) return invalid("Pass locator css or target, not both.");
        if (typeof query.css !== "string" || !query.css.trim()) return invalid("Locator css must be a non-empty string.");
        query.target = `css:${query.css}`;
        delete query.css;
      }
      try { validateElementLocator(query); }
      catch (error) {
        throw Object.assign(new TypeError(error instanceof Error ? error.message : String(error)), error, { code: "INVALID_ARGUMENTS" });
      }
      Object.freeze(query);
      const bindingKeys = ["target", "css", "selector", "locator", "index", "nth"];
      const boundCall = (name: string, args: Arguments = {}) => call(name, {
        ...options(args, bindingKeys), locator: { ...query },
      });
      function action(name: string, params: Arguments = {}, inputOptions: ActionOptions = {}) {
        // Hidden compatibility: waitFor and waitOptions are the retired spelling of expect.
        const { waitFor, waitOptions, ...given } = options(inputOptions);
        if (waitOptions !== undefined && waitFor === undefined) return invalid(`${name} does not accept waitOptions. Options: expect, timeout.`);
        const legacyWait = waitOptions === undefined ? {} : options(waitOptions as Arguments);
        const { expect = waitFor, timeout, tabAlias, ...rest } = { ...legacyWait, ...given };
        if (expect !== undefined && expect !== "navigation" && expect !== "popup") return invalid("Action expect must be navigation or popup.");
        const allowed = ["expect", "timeout", ...(name === "fill" ? ["submit"] : []), ...(expect === "popup" ? ["tabAlias"] : [])];
        const unknown = [...Object.keys(rest).filter(key => !allowed.includes(key)), ...(tabAlias !== undefined && expect !== "popup" ? ["tabAlias"] : [])];
        if (unknown.length) return invalid(`${name} does not accept ${unknown.join(", ")}. Options: ${allowed.join(", ")}.`);
        const args = { ...rest, ...params, locator: { ...query }, action: name, ...(timeout !== undefined ? { timeout } : {}) };
        if (!expect) return call("act_on_element", args);
        return call(`wait_for_${expect}`, {
          ...(timeout !== undefined ? { timeout } : {}), ...(tabAlias !== undefined ? { tabAlias } : {}),
          trigger: { name: "act_on_element", args: { ...args, tabRef } },
        });
      }
      const text = (method: string, field: string, value: unknown) => typeof value === "string" ? { [field]: value }
        : invalid(`${method} requires a string ${field}.`);
      const inspectState = async (allowNotFound = false) => {
        try {
          return await boundCall("inspect_element") as { visible?: boolean; disabled?: boolean; checked?: boolean };
        } catch (error) {
          if (allowNotFound && (error as { code?: string })?.code === "ELEMENT_NOT_FOUND") return null;
          throw error;
        }
      };
      const element = guard("locator", {
        nth(index: number) { return locator({ ...query, nth: index }); },
        async count() {
          const result = await boundCall("find_elements", { countOnly: true }) as { count: number };
          return result.count;
        },
        click(opts?: ActionOptions) { return action("click", {}, opts); },
        doubleClick(opts?: ActionOptions) { return action("double_click", {}, opts); },
        hover(opts?: ActionOptions) { return action("hover", {}, opts); },
        fill(value: string, opts?: ActionOptions) { return action("fill", text("fill", "value", value), opts); },
        press(key: string, opts?: ActionOptions) { return action("press", text("press", "key", key), opts); },
        select(value: string, opts?: ActionOptions) { return action("select", text("select", "value", value), opts); },
        check(opts?: ActionOptions) { return action("check", {}, opts); },
        uncheck(opts?: ActionOptions) { return action("uncheck", {}, opts); },
        scrollIntoView(opts?: ActionOptions) { return action("scroll", {}, opts); },
        /** Hidden compatibility for scrollIntoView. */
        scroll(opts?: ActionOptions) { return action("scroll", {}, opts); },
        dragTo(destination: object, opts?: ActionOptions) {
          const end = locators.get(destination);
          if (!end || end.tabRef !== tabRef) return invalid("Drag destination must be a locator bound to the same tabRef.");
          return action("drag", { destination: { locator: { ...end.query } } }, opts);
        },
        wait(opts: Arguments = {}) { return boundCall("wait_for_element", opts); },
        inspect(opts: Arguments = {}) { return boundCall("inspect_element", opts); },
        screenshot(opts: Arguments = {}) { return boundCall("screenshot", opts); },
        axTree(opts: Arguments = {}) { return boundCall("get_ax_tree", opts); },
        read(opts: Arguments = {}) {
          return boundCall("read_article", { limit: 4000, ...options(opts, ["source"]), source: "target" });
        },
      }, LOCATOR_HINTS, {
        first() { return locator({ ...query, nth: 0 }); },
        dblclick(opts?: ActionOptions) { return action("double_click", {}, opts); },
        selectOption(choice: unknown, opts?: ActionOptions) {
          return action("select", { value: selectChoice("selectOption", choice) }, opts);
        },
        waitFor(opts: Arguments = {}) { return boundCall("wait_for_element", secondsOpts(opts)); },
        async isVisible() { const info = await inspectState(true); return info ? Boolean(info.visible) : false; },
        async isHidden() { const info = await inspectState(true); return info ? !info.visible : true; },
        async isEnabled() { const info = await inspectState(); return !info?.disabled; },
        async isDisabled() { const info = await inspectState(); return Boolean(info?.disabled); },
        async isChecked() { const info = await inspectState(); return Boolean(info?.checked); },
      });
      locators.set(element, { tabRef, query });
      return element;
    }
    return guard("qz.tab", {
      tabRef,
      locator,
      goto(url: string, opts: Arguments = {}) { return call("navigate", { ...options(opts, ["url"]), url }); },
      read(opts: Arguments = {}) { return call("read_article", { limit: 4000, ...opts }); },
      /** Every match as an Array, in the order of page.locator({...query, nth}). */
      find(opts: FindQuery = {}): Promise<ElementObservation[]> {
        const args = options(opts);
        if (Object.hasOwn(args, "countOnly")) return invalid("Use page.locator(query).count() to count matches.");
        return call("find_all_elements", serializePattern(args, "pattern"))
          .then(result => (result as { results: ElementObservation[] }).results);
      },
      axTree(opts: Arguments = {}) { return call("get_ax_tree", opts); },
      screenshot(opts: Arguments = {}) { return call("screenshot", opts); },
      scroll(opts: { direction?: "up" | "down" | "top" | "bottom"; pixels?: number; timeout?: number } = {}) {
        return call("scroll_page", options(opts, ["target", "locator", "nth", "index", "selector"]));
      },
      evaluate(code: PageFunction, args?: unknown, opts: Arguments = {}) {
        return call("evaluate", { ...options(opts, ["code", "args"]), code, ...(args !== undefined ? { args } : {}) });
      },
      close(opts: Arguments = {}) { return call("close_tab", opts); },
      setMode(mode: "desktop" | "mobile", opts: Arguments = {}) {
        return call("set_page_mode", { ...options(opts, ["mode"]), mode });
      },
      waitForURL(urlPattern: string | RegExp, opts: Arguments = {}) {
        if (!(urlPattern instanceof RegExp) && typeof urlPattern !== "string") return invalid("Pass a URL pattern string or RegExp.");
        return call("wait_for_url", serializePattern({ ...options(opts, ["urlPattern"]), urlPattern }, "urlPattern"));
      },
      waitForLoad(opts: Arguments = {}) { return call("wait_for_load", opts); },
      waitForFunction(code: PageFunction, args?: unknown, opts: Arguments = {}) {
        return call("wait_for_function", { ...options(opts, ["code", "args"]), code, ...(args !== undefined ? { args } : {}) });
      },
    }, PAGE_HINTS, {
      async title() { return String(await call("evaluate", { code: "() => document.title" }) ?? ""); },
      waitForLoadState(state: unknown = "load", opts: Arguments = {}) {
        const hasState = state === undefined || typeof state === "string";
        if (!hasState && (!state || typeof state !== "object" || Array.isArray(state) || Object.keys(opts).length > 0)) {
          return invalid('waitForLoadState expects ("load" | "domcontentloaded" | "networkidle", options?).');
        }
        const mode = hasState ? (state ?? "load") : "load";
        const parsed = secondsOpts((hasState ? opts : state) as Arguments);
        if (mode === "networkidle") return call("wait_for_network_idle", parsed);
        if (mode === "load" || mode === "domcontentloaded") return call("wait_for_load", parsed);
        return invalid('waitForLoadState state must be "load", "domcontentloaded", or "networkidle".');
      },
      waitForSelector(target: string, opts: Arguments = {}) {
        return locator(nonEmptyString("waitForSelector", "target", target)).wait(secondsOpts(opts));
      },
      getByRole(role: string, opts: Arguments = {}) {
        return locator({ ...options(opts, ["role"]), role: nonEmptyString("getByRole", "role", role) });
      },
      getByText(value: string, opts: Arguments = {}) {
        return locator({ ...options(opts, ["text"]), text: nonEmptyString("getByText", "text", value) });
      },
      getByLabel(name: string, opts: Arguments = {}) {
        return locator({ ...options(opts, ["name"]), name: nonEmptyString("getByLabel", "name", name) });
      },
      click(target: string, opts?: ActionOptions) { return locator(nonEmptyString("click", "target", target)).click(opts); },
      dblclick(target: string, opts?: ActionOptions) { return locator(nonEmptyString("dblclick", "target", target)).doubleClick(opts); },
      hover(target: string, opts?: ActionOptions) { return locator(nonEmptyString("hover", "target", target)).hover(opts); },
      fill(target: string, value: string, opts?: ActionOptions) { return locator(nonEmptyString("fill", "target", target)).fill(value, opts); },
      press(target: string, key: string, opts?: ActionOptions) { return locator(nonEmptyString("press", "target", target)).press(key, opts); },
      check(target: string, opts?: ActionOptions) { return locator(nonEmptyString("check", "target", target)).check(opts); },
      uncheck(target: string, opts?: ActionOptions) { return locator(nonEmptyString("uncheck", "target", target)).uncheck(opts); },
      selectOption(target: string, choice: unknown, opts?: ActionOptions) {
        return locator(nonEmptyString("selectOption", "target", target)).select(selectChoice("selectOption", choice), opts);
      },
    }, prop => /^wait/i.test(prop) ? PAGE_WAIT_HINT : undefined);
  }
  return guard("qz", {
    tab,
    openTab(opts: Arguments) { return callTool("open_tab", options(opts)); },
    listTabs(opts: Arguments = {}) { return callTool("list_tabs", options(opts)); },
    listTools(opts: Arguments = {}) { return callTool("list_tools", options(opts)); },
    call(name: string, args: Arguments = {}) { return callTool(name, options(args)); },
  }, QZ_HINTS);
}
