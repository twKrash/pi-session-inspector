import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { InspectorBundle } from "../../src/ui/bundle.ts";
import { createTranslator } from "../../src/ui/i18n.ts";
import { ENGLISH_CATALOG as CATALOG } from "../../src/ui/i18n/catalog.ts";
import { SNAPSHOT_STYLESHEET } from "../../src/ui/snapshot.ts";
import {
  type InspectorUiSnapshot,
  type UiHistorySessionPage,
  projectInspectorUi,
  type UiAgentParent,
  type UiAgentRow,
} from "../../src/ui/ui-projection.ts";
import { WEB_ASSETS } from "../../src/ui/web-assets.ts";
import { calendarFree, forbiddenCapabilities } from "../helpers/asset-gate.ts";
import {
  createWebClient,
  type StubElement,
} from "../helpers/client-harness.ts";

/**
 * The readable browser sources (`scripts/web/`) implement route, range intent,
 * navigation, HTTP bootstrap and DOM rendering. These tests execute generated
 * shipped bytes in a `vm` context with a stub DOM, so what they pin is what a
 * browser runs. Report semantics stay pinned in `ui-projection.test.ts` and
 * `snapshot.test.ts`; nothing here recomputes them.
 */

const ASSET_PATHS = {
  shell: "src/ui/web/shell.html",
  style: "src/ui/web/style.css",
  client: "src/ui/web/client.bundle.js",
} as const;

const SCRIPTS: readonly (keyof typeof ASSET_PATHS)[] = ["client"];

const PROJECT_ROOT = new URL("../../", import.meta.url);
const PROJECT_ROOT_PATH = fileURLToPath(PROJECT_ROOT);

/**
 * A value that crossed the `vm` realm, as its plain test-realm structure: the
 * scripts' objects have their own `Object.prototype`, which strict deep equality
 * would otherwise report as a difference.
 */
function plain(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value));
}

function assetText(name: keyof typeof ASSET_PATHS): string {
  return readFileSync(new URL(ASSET_PATHS[name], PROJECT_ROOT), "utf8");
}

/** The fixture bundle, projected by L2 exactly as the API returns it. */
function uiSnapshot(): InspectorUiSnapshot {
  const bundle = JSON.parse(
    readFileSync(
      new URL("../fixtures/bundles/inspector-bundle.json", import.meta.url),
      "utf8",
    ),
  ) as InspectorBundle;
  return projectInspectorUi({ projectName: "test-project", bundle });
}

const ALL_TABS = [
  "overview",
  "llm",
  "tools",
  "skills",
  "integrations",
  "environment",
  "errors",
  "ledger",
];

// ---------------------------------------------------------------------------
// The asset boundary
// ---------------------------------------------------------------------------

test("the generated client asset is fresh", () => {
  execFileSync(process.execPath, ["scripts/build-web.mjs", "--check"], {
    cwd: PROJECT_ROOT_PATH,
    stdio: "pipe",
  });
});

test("the loader reads exactly the three known files and serves their bytes", () => {
  assert.deepEqual(Object.keys(WEB_ASSETS).sort(), [
    "client",
    "shell",
    "style",
  ]);
  for (const name of Object.keys(ASSET_PATHS) as (keyof typeof ASSET_PATHS)[]) {
    assert.equal(typeof WEB_ASSETS[name], "string", name);
    assert.equal(WEB_ASSETS[name].length > 0, true, name);
    assert.equal(WEB_ASSETS[name], assetText(name), name);
  }
  // The record is data: no path lookup, no function, no locator surface.
  assert.deepEqual(
    Object.values(WEB_ASSETS).map((value) => typeof value),
    ["string", "string", "string"],
  );
});

test("the stylesheet is the one source for the asset and the snapshot", () => {
  // The snapshot inlines and hashes the shipped bytes themselves, so the two
  // cannot drift apart.
  assert.equal(SNAPSHOT_STYLESHEET, WEB_ASSETS.style);
  assert.equal(
    WEB_ASSETS.style.startsWith("\n\n:root{color-scheme:light"),
    true,
  );
  assert.equal(WEB_ASSETS.style.trimEnd().endsWith("}"), true);
  assert.equal(WEB_ASSETS.style.includes("<"), false);
});

test("the shell is report-free and loads the generated client asset", () => {
  const shell = WEB_ASSETS.shell;
  // No report payload, no catalog blob, no attribute a report could arrive in.
  for (const forbidden of [
    "report-data",
    "catalog-data",
    "application/json",
    "data-session=",
    "data-metric=",
    "sessionId",
    "aria-current=",
  ]) {
    assert.equal(shell.includes(forbidden), false, forbidden);
  }
  // One external script only: the bundle is loaded after the fixed landmarks.
  const scriptTags = shell.match(/<script[^>]*>/g) ?? [];
  assert.deepEqual(scriptTags, ['<script src="/client.js">']);
  assert.equal(
    shell.indexOf('<script src="/client.js">') >
      shell.indexOf('id="announcement"'),
    true,
  );
  assert.deepEqual(
    [...shell.matchAll(/(?:href|src)="(\/[^"]+)"/g)].map((match) => match[1]),
    ["/style.css", "/client.js"],
  );
  // The fixed landmarks the client renders into.
  for (const landmark of [
    "loading",
    "error",
    "navigation",
    "scope",
    "range",
    "tabs",
    "view",
    "announcement",
    "live-status",
  ]) {
    assert.equal(shell.includes(`id="${landmark}"`), true, landmark);
  }
});

test("no shipped asset carries unsafe storage, alternate sockets, or html sinks", () => {
  assert.equal((WEB_ASSETS.client.match(/\bnew WebSocket\(/g) ?? []).length, 1);
  assert.equal(WEB_ASSETS.client.includes("/api/v1/ui-live"), true);
  for (const name of [...SCRIPTS, "shell"] as const) {
    const source = WEB_ASSETS[name];
    for (const forbidden of [
      "innerHTML",
      "outerHTML",
      "insertAdjacentHTML",
      "document.write",
      "localStorage",
      "sessionStorage",
      "document.cookie",
      "EventSource",
      "XMLHttpRequest",
      "eval(",
      "new Function",
    ]) {
      assert.equal(source.includes(forbidden), false, `${name}: ${forbidden}`);
    }
  }
  for (const name of SCRIPTS) {
    // Classic scripts: no module loading, no host access, no runtime code
    // evaluation. This parses the shipped bytes instead of scanning for the
    // substrings `import ` / `export `, which is only a proxy for the rule and
    // which library diagnostics (a message telling a developer which plugin to
    // import) can trip without any capability being present.
    assert.deepEqual(
      forbiddenCapabilities(WEB_ASSETS[name], name),
      [],
      `${name} must not load modules or evaluate code`,
    );
  }
});

test("the capability gate detects every capability it names", () => {
  // A gate that cannot fail is not a gate: these synthetic sources must each be
  // reported, and inert text must not be.
  const samples: [string, string][] = [
    ['import x from "mod";', "static-module-syntax"],
    ['export { x } from "mod";', "static-module-syntax"],
    ['import("mod");', "dynamic-import"],
    ["import.meta.url;", "import-meta"],
    ['require("node:fs");', "host-loader-call"],
    ["eval('1');", "dynamic-code-eval"],
    ["new Function('return 1');", "dynamic-code-eval"],
  ];
  for (const [source, kind] of samples) {
    assert.equal(
      forbiddenCapabilities(source, "synthetic.js").some(
        (finding) => finding.kind === kind,
      ),
      true,
      `${kind} in ${source}`,
    );
  }
  // The false positive that blocked the chart library: a diagnostic naming the
  // word import is not module loading.
  assert.deepEqual(
    forbiddenCapabilities(
      'console.warn("Please import and register the plugin");',
      "synthetic.js",
    ),
    [],
  );
  // Nor is a comment, or a string that quotes module syntax.
  assert.deepEqual(
    forbiddenCapabilities(
      '// import x from "mod";\nconst text = "export { x }";\nconst y = 1;\n',
      "synthetic.js",
    ),
    [],
  );
});

test("the calendar gate reports calls, not mentions", () => {
  assert.equal(calendarFree("const x = 1;", "synthetic.js"), true);
  assert.equal(
    calendarFree(
      "// Date.now is never called here\nconst x = 1;",
      "synthetic.js",
    ),
    true,
  );
  assert.equal(calendarFree("Date.now();", "synthetic.js"), false);
  assert.equal(calendarFree("new Date();", "synthetic.js"), false);
  assert.equal(calendarFree("Date.parse(value);", "synthetic.js"), false);
  assert.equal(calendarFree("Date.UTC(2026, 0, 1);", "synthetic.js"), false);
});

test("the shipped scripts contain no L2 range, aggregation, or verdict function", () => {
  // Names L2 owns. An asset that mentions one is implementing report semantics
  // a second time, whatever its call site intended.
  const l2Names = [
    "resolveRange",
    "filterView",
    "historyRowRange",
    "periodTotals",
    "periodComposition",
    "isInRange",
    "latestObservedDate",
    "shiftUtcDay",
    "presetRange",
    "parseRangeOptions",
    "sessionView",
    "projectInspectorUi",
    "aggregateUsageLabels",
    "toolSummary(",
    "toolCalls(",
    "toolDuration(",
    "errorHeadline",
    "modelRangeRows",
    "reachesBeforeRetained",
    "partialContribution",
  ];
  for (const name of SCRIPTS) {
    const source = WEB_ASSETS[name];
    for (const forbidden of l2Names) {
      assert.equal(source.includes(forbidden), false, `${name}: ${forbidden}`);
    }
  }
});

test("Inspector's own browser sources do no calendar arithmetic", () => {
  // A range is an intent, never a computed span, and no Inspector figure may
  // depend on the wall clock. This is scoped to the sources Inspector writes:
  // the shipped asset also carries vendored library code whose date calls are
  // inert in this configuration, and which the behavioural test below pins.
  for (const name of ["route.js", "range.js", "client.js", "chart.ts"]) {
    const source = readFileSync(
      new URL(`../../scripts/web/${name}`, import.meta.url),
      "utf8",
    );
    for (const forbidden of [
      "resolveRange",
      "filterView",
      "historyRowRange",
      "periodTotals",
      "isInRange",
      "latestObservedDate",
      "shiftUtcDay",
      "presetRange",
      "parseRangeOptions",
      "projectInspectorUi",
    ]) {
      assert.equal(source.includes(forbidden), false, `${name}: ${forbidden}`);
    }
    assert.equal(calendarFree(source, name), true, `${name}: date arithmetic`);
  }
});

test("the shipped client renders without reading the current wall clock", async () => {
  // The runtime contract is narrower than "no Date at all": an uncontrolled
  // read of the *current* time is what must not happen. `new Date()` with no
  // argument and `Date.now()` are those reads; deterministic conversions such
  // as `Date.parse(explicitValue)` and `Date.UTC(...)` stay allowed, and the
  // separate calendarFree() rule keeps Inspector's own browser sources free of
  // calendar arithmetic.
  class ClockProbe extends Date {
    constructor(...args: unknown[]) {
      if (args.length === 0) throw new Error("wall clock read: new Date()");
      // SAFETY: the probe only needs the inherited Date behaviour for explicit
      // values, which this suite never constructs.
      super(...(args as [number]));
    }

    static override now(): number {
      throw new Error("wall clock read: Date.now()");
    }
  }
  const harness = createWebClient({
    globals: { Date: ClockProbe },
    hash: "#/current/overview?scope=tree",
    responses: [uiSnapshot()],
  });
  await harness.start();
  assert.equal(harness.element("title").textContent, "A session, in focus.");
  // The chart is drawn — the canvas is sized by the renderer, not by the clock.
  const canvases = harness.element("view").querySelectorAll("canvas");
  assert.equal(canvases.length, 1);
  assert.equal((canvases[0]?.width ?? 0) > 0, true);
  // A second render (a range change) goes through the same path.
  const seven = control(harness, "range", "days", "7");
  harness.click(seven);
  await settle();
  assert.equal(harness.fetches().length, 2);
  assert.equal(harness.element("view").querySelectorAll("canvas").length, 1);
});

test("no raw producer field name or host path reaches a browser asset", () => {
  for (const name of [...SCRIPTS, "shell"] as const) {
    const source = WEB_ASSETS[name];
    for (const forbidden of [
      "tool_result",
      "tool_use",
      "input_tokens",
      "output_tokens",
      "cache_read_tokens",
      "cache_write_tokens",
      "usage_lines",
      "session_file",
      "filePath",
      "rawMessage",
      "assistant_text",
      "/home/",
    ]) {
      assert.equal(source.includes(forbidden), false, `${name}: ${forbidden}`);
    }
  }
});

test("the browser renders the shared catalog's copy", async () => {
  // One plain key and one interpolation, read from the same catalog the
  // TypeScript renderers use. The browser carries no table of its own to
  // compare against; what it renders is the catalog's own text.
  const catalog = createTranslator("en");
  const first = uiSnapshot();
  const second = uiSnapshot();
  if (second.current.tree.range?.resolved === undefined) {
    throw new Error("fixture must resolve a tree range");
  }
  second.current.tree.range.resolved = {
    preset: 7,
    from: "2026-01-27",
    to: "2026-02-02",
  };
  const harness = createWebClient({ responses: [first, second], hash: "" });
  await harness.start();

  assert.equal(
    harness.element("title").textContent,
    catalog("heading.current"),
  );
  assert.equal(
    harness.element("range-name").textContent,
    catalog("range.custom"),
  );
  harness.click(control(harness, "range", "days", "7"));
  await settle();
  assert.equal(
    harness.element("range-name").textContent,
    catalog("range.last", { days: 7 }),
  );
});

test("the assets own one namespace with route, range, i18n, format, and start", async () => {
  const harness = createWebClient({ responses: [uiSnapshot()] });
  await harness.start();
  const injected = [
    "document",
    "window",
    "location",
    "history",
    "localStorage",
    "sessionStorage",
    "navigator",
    "fetch",
    "console",
    "setTimeout",
    "clearTimeout",
    "WebSocket",
    "getComputedStyle",
    "ResizeObserver",
    "MutationObserver",
  ];
  const added = Object.keys(harness.context).filter(
    (key) => !injected.includes(key) && key !== "globalThis",
  );
  assert.deepEqual(added, ["SessionInspectorWeb"]);
  const namespace = harness.context.SessionInspectorWeb as Record<
    string,
    unknown
  >;
  assert.deepEqual(Object.keys(namespace).sort(), [
    "agentTree",
    "chart",
    "format",
    "i18n",
    "range",
    "route",
    "start",
  ]);
  assert.equal(typeof namespace.start, "function");
  // The cost rule is the shared one, not a second implementation.
  const format = namespace.format as Record<string, unknown>;
  assert.deepEqual(Object.keys(format).sort(), [
    "collapseRows",
    "confidenceTone",
    "cost",
    "localTimestamp",
    "unavailableColumns",
    "version",
  ]);
  // The build embeds this package's own version, so the page names its build.
  const manifest = JSON.parse(
    readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
  ) as { version: string };
  assert.equal(format.version, `v${manifest.version}`);
  assert.equal(
    (format.localTimestamp as (iso: string, zone: string) => string)(
      "2026-10-30T20:03:35.831Z",
      "UTC",
    ),
    "2026-10-30 20:03:35 UTC",
  );
  assert.equal(typeof format.cost, "function");
  assert.equal((format.cost as (value: number) => string)(0.0049), "$0.0049");
  assert.equal((format.cost as (value: number) => string)(0), "$0.00");
  // The execution topology is the shared projection too.
  const agentTree = namespace.agentTree as Record<string, unknown>;
  assert.deepEqual(Object.keys(agentTree).sort(), [
    "build",
    "filter",
    "sortByDuration",
  ]);
  // The chart namespace is the adapter: create, recolor, palette.
  const chart = namespace.chart as Record<string, unknown>;
  assert.deepEqual(Object.keys(chart).sort(), [
    "applyChartTheme",
    "chartTheme",
    "createDailyChart",
  ]);
  const i18n = namespace.i18n as Record<string, unknown>;
  assert.equal(typeof i18n.t, "function");
  assert.equal(
    (i18n.t as (key: string, values?: Record<string, number>) => string)(
      "range.last",
      { days: 7 },
    ),
    "Last 7 days",
  );
  // The route module owns the closed vocabularies and the four route behaviors.
  const route = namespace.route as Record<string, unknown>;
  assert.deepEqual(Object.keys(route).sort(), [
    "agentViews",
    "defaultAgentView",
    "defaultEnvPanel",
    "derive",
    "entityKinds",
    "envPanels",
    "key",
    "parse",
    "rangeQuery",
    "sections",
    "serialize",
    "tabs",
  ]);
  // The Agents presentation is a closed vocabulary whose default is the tree.
  assert.deepEqual(plain(route.agentViews), ["tree", "table"]);
  assert.equal(route.defaultAgentView, "tree");
  // The Environment subview is a closed vocabulary whose default is Commands.
  assert.deepEqual(plain(route.envPanels), ["commands", "sources"]);
  assert.equal(route.defaultEnvPanel, "commands");
  assert.deepEqual(plain(route.sections), ["current", "history", "global"]);
  assert.deepEqual(plain(route.entityKinds), [
    "model",
    "tool",
    "agent",
    "error",
    "integration",
    "command",
    "skill",
    "source",
  ]);
  // The range module owns the intent grammar and the bounded preset vocabulary.
  const range = namespace.range as Record<string, unknown>;
  assert.deepEqual(Object.keys(range).sort(), [
    "parse",
    "presets",
    "query",
    "serialize",
  ]);
  assert.deepEqual(plain(range.presets), [7, 14, 30]);
});

// ---------------------------------------------------------------------------
// route.js
// ---------------------------------------------------------------------------

type ParsedRoute = {
  route: {
    section: string;
    tab: string;
    scope: string;
    session?: string;
    cursor?: string;
    range?: { kind: string; preset?: number; from?: string; to?: string };
    entity?: { kind: string; id: string };
    table?: { query?: string; sort?: string };
  };
  notice?: string;
};

type RouteNamespace = {
  sections: readonly string[];
  tabs: readonly string[];
  parse(
    hash: string,
    options: {
      scope: string;
      capabilities: Record<string, string[]>;
      knownIds: readonly string[];
    },
  ): ParsedRoute;
  serialize(route: unknown): string;
  key(route: unknown): string;
  derive(
    route: unknown,
    capabilities: Record<string, string[]>,
  ): {
    activeSection: string;
    activeTab: string;
    visibleTabs: string[];
    scope: string;
    notice?: string;
    focusTarget: string;
  };
};

type RangeNamespace = {
  parse(
    query: string,
  ): { ok: true; intent?: unknown } | { ok: false; code: string };
  serialize(intent: unknown): [string, string][];
  query(intent: unknown): string;
};

/** The namespaces exactly as the shipped scripts expose them. */
function namespaces(): { route: RouteNamespace; range: RangeNamespace } {
  const namespace = createWebClient({}).context.SessionInspectorWeb as {
    route: RouteNamespace;
    range: RangeNamespace;
  };
  return { route: namespace.route, range: namespace.range };
}

const CAPABILITIES = {
  current: ALL_TABS,
  history: ["overview"],
  global: ["overview"],
};

test("the route round-trips the canonical parameter order", () => {
  const { route } = namespaces();
  const cases: [Record<string, unknown>, string][] = [
    [
      { section: "current", tab: "overview", scope: "tree" },
      "#/current/overview?scope=tree",
    ],
    [
      {
        section: "current",
        tab: "llm",
        scope: "active",
        range: { kind: "preset", preset: 7 },
      },
      "#/current/llm?scope=active&preset=7",
    ],
    [
      {
        section: "current",
        tab: "llm",
        scope: "tree",
        view: "table",
        range: { kind: "preset", preset: 7 },
        entity: { kind: "agent", id: "acme/alpha" },
      },
      "#/current/llm?scope=tree&view=table&preset=7&entity=agent%3Aacme%2Falpha",
    ],
    [
      {
        section: "current",
        tab: "llm",
        scope: "active",
        // The default presentation is not serialized: the tree is what a route
        // that names no view renders, so one presentation still has one string.
        view: "tree",
      },
      "#/current/llm?scope=active",
    ],
    [
      {
        section: "current",
        tab: "environment",
        scope: "tree",
        view: "table",
        panel: "sources",
        entity: { kind: "source", id: "builtin" },
      },
      "#/current/environment?scope=tree&view=table&panel=sources&entity=source%3Abuiltin",
    ],
    [
      {
        section: "current",
        tab: "environment",
        scope: "active",
        // The default subview is not serialized: one subview still has one
        // string, exactly as the default Agents presentation does.
        panel: "commands",
      },
      "#/current/environment?scope=active",
    ],
    [
      {
        section: "history",
        tab: "overview",
        scope: "tree",
        range: { kind: "custom", from: "2026-01-01", to: "2026-01-31" },
      },
      "#/history/overview?from=2026-01-01&to=2026-01-31",
    ],
    [
      {
        section: "history",
        tab: "overview",
        scope: "tree",
        session: "session-a",
        entity: { kind: "model", id: "acme/alpha" },
        table: { query: "acme", sort: "name" },
      },
      "#/history/overview?session=session-a&entity=model%3Aacme%2Falpha&q=acme&sort=name",
    ],
  ];
  for (const [input, expected] of cases) {
    assert.equal(route.serialize(input), expected);
    assert.equal(route.key(input), expected);
    const parsed = route.parse(expected, {
      scope: "active",
      capabilities: CAPABILITIES,
      knownIds: ["session-a", "acme/alpha", "builtin"],
    });
    assert.equal(parsed.notice, undefined, expected);
    assert.equal(route.serialize(parsed.route), expected, expected);
  }
});

test("History cursors are bounded, canonical, and retained with session routes", () => {
  const { route } = namespaces();
  const cursor = "eyJ2ZXJzaW9uIjoxfQ";
  const hash = route.serialize({
    section: "history",
    tab: "overview",
    cursor,
    range: { kind: "custom", from: "2026-01-01", to: "2026-01-31" },
    session: "session-a",
  });
  assert.equal(
    hash,
    "#/history/overview?from=2026-01-01&to=2026-01-31&cursor=" +
      cursor +
      "&session=session-a",
  );
  const parsed = route.parse(hash, {
    scope: "tree",
    capabilities: CAPABILITIES,
    knownIds: ["session-a"],
  });
  assert.equal(parsed.route.cursor, cursor);
  assert.equal(parsed.route.session, "session-a");
  assert.equal(route.serialize(parsed.route), hash);

  for (const invalid of ["bad=cursor", "x".repeat(449)]) {
    const dropped = route.parse(
      `#/history/overview?cursor=${encodeURIComponent(invalid)}`,
      { scope: "tree", capabilities: CAPABILITIES, knownIds: [] },
    );
    assert.equal("cursor" in dropped.route, false);
  }
  assert.equal(
    route.serialize({ section: "current", tab: "overview", cursor }),
    "#/current/overview?scope=active",
  );
  assert.equal(
    route.serialize({
      section: "history",
      tab: "overview",
      cursor: "bad=cursor",
    }),
    "#/history/overview",
  );
});

test("the route coerces its closed vocabularies and never echoes an unknown id", () => {
  const { route } = namespaces();
  const parsed = route.parse(
    "#/nope/sideways?scope=sideways&session=SECRET&entity=tool%3ASECRET&q=kept",
    { scope: "active", capabilities: CAPABILITIES, knownIds: ["session-a"] },
  );
  assert.equal(parsed.route.section, "current");
  assert.equal(parsed.route.tab, "overview");
  assert.equal(parsed.route.scope, "active");
  assert.equal("session" in parsed.route, false);
  assert.equal("entity" in parsed.route, false);
  assert.equal(parsed.notice, "section-unavailable");
  assert.equal(route.serialize(parsed.route).includes("SECRET"), false);
  // The one table field the grammar accepts is carried through as given.
  assert.equal(parsed.route.table?.query, "kept");

  // A known session and a known entity id are kept: the payload exposes them.
  const kept = route.parse(
    "#/history/overview?session=session-a&entity=tool%3Acall-a",
    {
      scope: "tree",
      capabilities: CAPABILITIES,
      knownIds: ["session-a", "call-a"],
    },
  );
  assert.equal(kept.route.session, "session-a");
  assert.deepEqual(plain(kept.route.entity), { kind: "tool", id: "call-a" });
  assert.equal(kept.notice, undefined);
});

test("the route parses a range intent and refuses to resolve one", () => {
  const { route, range } = namespaces();
  const options = {
    scope: "active",
    capabilities: CAPABILITIES,
    knownIds: [],
  };
  assert.deepEqual(
    plain(
      route.parse("#/current/overview?scope=tree&preset=14", options).route
        .range,
    ),
    {
      kind: "preset",
      preset: 14,
    },
  );
  assert.deepEqual(
    plain(
      route.parse(
        "#/current/overview?scope=tree&from=2026-01-01&to=2026-01-02",
        options,
      ).route.range,
    ),
    { kind: "custom", from: "2026-01-01", to: "2026-01-02" },
  );
  // A lone endpoint is not a range: nothing is applied, and the code is bounded.
  const lone = route.parse(
    "#/current/overview?scope=tree&from=2026-01-01",
    options,
  );
  assert.equal("range" in lone.route, false);
  assert.equal(lone.notice, "range-restored");
  // The intent vocabulary has no resolvable form in the browser.
  for (const name of [
    "resolveRange",
    "filterView",
    "historyRowRange",
    "isInRange",
    "latestObservedDate",
    "parseRangeOptions",
  ]) {
    assert.equal(
      (range as unknown as Record<string, unknown>)[name],
      undefined,
      name,
    );
  }
});

test("the derived view coerces a tab the section cannot render", () => {
  const { route } = namespaces();
  const derived = route.derive(
    { section: "history", tab: "llm", scope: "tree" },
    CAPABILITIES,
  );
  assert.equal(derived.activeSection, "history");
  assert.deepEqual(derived.visibleTabs, ["overview"]);
  assert.equal(derived.activeTab, "overview");
  assert.equal(derived.notice, "tab-unavailable");
  assert.equal(derived.focusTarget, "section-heading");
  assert.equal("range" in derived, false);

  // A section that can render nothing is silent about its own default tab.
  const nothing = route.derive(
    { section: "current", tab: "overview", scope: "active" },
    { current: [], history: ["overview"], global: ["overview"] },
  );
  assert.deepEqual(nothing.visibleTabs, []);
  assert.equal(nothing.notice, undefined);
});

test("the route parses anything, keeps no null field, and derives only render state", () => {
  const { route } = namespaces();
  const options = {
    scope: "active",
    capabilities: CAPABILITIES,
    knownIds: [],
  };
  // Parsing is total: a hostile or malformed hash degrades to a section default
  // and at most a bounded notice code, and nothing from the input is echoed.
  for (const hash of [
    "",
    "#",
    "#/",
    "#/current",
    "#/current/tools?",
    "#/%E0%A4%A/overview",
    "#/current/tools?q=%E0%A4%A",
    "#/current/tools?entity=%E0%A4%A&q=ok",
    "https://example.test/#/current/tools?scope=tree",
    "#/current/tools?scope",
    "#/current/tools?=value",
    "#/current/tools?entity=tool:call-abc",
    undefined as unknown as string,
    null as unknown as string,
  ]) {
    const parsed = route.parse(hash, options);
    assert.equal(
      ["current", "history", "global"].includes(parsed.route.section),
      true,
      String(hash),
    );
    assert.equal(typeof parsed.route.tab, "string", String(hash));
    assert.equal(
      /"|%E0|SECRET/.test(route.serialize(parsed.route)),
      false,
      String(hash),
    );
  }
  // A malformed escape is not a value: the parameter is dropped, never echoed,
  // and a full URL contributes only its fragment.
  assert.deepEqual(
    plain(
      route.parse("#/current/tools?q=%E0%A4%A&sort=cost", options).route.table,
    ),
    { sort: "cost" },
  );
  assert.equal(
    route.serialize(
      route.parse(
        "https://example.test/secret/path#/current/tools?scope=tree",
        options,
      ).route,
    ),
    "#/current/tools?scope=tree",
  );
  // An optional field that is absent or null serializes and keys as absent.
  const absent = { section: "current", tab: "llm", scope: "tree" };
  const nulled = {
    ...absent,
    range: null,
    entity: null,
    table: null,
  };
  assert.equal(route.key(nulled), "#/current/llm?scope=tree");
  assert.equal(route.key(nulled), route.key(absent));
  // Deriving exposes exactly the state that drives rendering: the resolved
  // range is not the browser's to know.
  const derived = route.derive(
    {
      section: "global",
      tab: "llm",
      scope: "tree",
      range: { kind: "preset", preset: 30 },
    },
    CAPABILITIES,
  );
  assert.deepEqual(Object.keys(derived).sort(), [
    "activeSection",
    "activeTab",
    "focusTarget",
    "notice",
    "scope",
    "visibleTabs",
  ]);
  assert.deepEqual(
    [
      derived.activeSection,
      derived.activeTab,
      derived.notice,
      derived.focusTarget,
    ],
    ["global", "overview", "tab-unavailable", "section-heading"],
  );
  // An untrusted capability table is no tabs, never a throw.
  const untrusted = {
    current: null,
    history: 7,
    global: ["overview"],
  } as unknown as Record<string, string[]>;
  assert.deepEqual(
    plain(
      route.derive(
        { section: "current", tab: "overview", scope: "active" },
        untrusted,
      ).visibleTabs,
    ),
    [],
  );
});

// ---------------------------------------------------------------------------
// range.js
// ---------------------------------------------------------------------------

test("the range module parses and serializes intent, and rejects the rest", () => {
  const { range } = namespaces();
  assert.deepEqual(plain(range.parse("preset=7")), {
    ok: true,
    intent: { kind: "preset", preset: 7 },
  });
  assert.deepEqual(plain(range.parse("")), { ok: true });
  assert.deepEqual(plain(range.parse("from=2026-01-01&to=2026-01-02")), {
    ok: true,
    intent: { kind: "custom", from: "2026-01-01", to: "2026-01-02" },
  });
  assert.deepEqual(plain(range.serialize({ kind: "preset", preset: 30 })), [
    ["preset", "30"],
  ]);
  assert.deepEqual(
    plain(
      range.serialize({ kind: "custom", from: "2026-01-01", to: "2026-01-02" }),
    ),
    [
      ["from", "2026-01-01"],
      ["to", "2026-01-02"],
    ],
  );
  assert.equal(range.query({ kind: "preset", preset: 7 }), "preset=7");
  assert.equal(
    range.query({ kind: "custom", from: "2026-01-01", to: "2026-01-02" }),
    "from=2026-01-01&to=2026-01-02",
  );
  for (const invalid of [
    "preset=7&from=2026-01-01",
    "from=2026-01-01",
    "to=2026-01-02",
    "from=2026-01-02&to=2026-01-01",
    "from=2026-1-1&to=2026-01-02",
    "preset=9",
    "preset=",
    "preset=7&preset=7",
    "scope=tree",
    `preset=${"7".repeat(600)}`,
  ]) {
    assert.deepEqual(
      plain(range.parse(invalid)),
      { ok: false, code: "invalid-range" },
      invalid,
    );
  }
});

// ---------------------------------------------------------------------------
// client.js: bootstrap and requests
// ---------------------------------------------------------------------------

const TOKEN = "Kq3Zt0m3Yc4v6b8n1m2Q4w5E6r7T8y9U0iO1p2A3s4D";
const ETAG_1 = `"${"A".repeat(43)}"`;
const ETAG_2 = `"${"B".repeat(43)}"`;
const ETAG_3 = `"${"C".repeat(43)}"`;
const RUNTIME_CAPABILITY = "R".repeat(43);

/** The kinds of the first events, in the order the client performed them. */
function kinds(events: readonly { kind: string }[]): string[] {
  return events.map((event) => event.kind);
}

test("the loaded browser scripts bootstrap data and wire the theme control", async () => {
  const harness = createWebClient({
    theme: "dark",
    responses: [uiSnapshot()],
    hash: `#token=${TOKEN}`,
  });
  // A browser evaluates classic scripts from shell.html without a host calling
  // an exported entry point.
  await settle();

  assert.deepEqual(harness.fetches(), [
    { url: "/api/v1/ui-session", authorization: `Bearer ${TOKEN}` },
    {
      url: "/api/v1/ui",
      authorization: `Bearer ${RUNTIME_CAPABILITY}`,
    },
  ]);
  assert.equal(harness.element("title").textContent, "A session, in focus.");
  const theme = harness.element("theme");
  assert.equal(harness.body().className.includes("theme-dark"), true);
  harness.click(theme);
  assert.equal(harness.body().className.includes("theme-dark"), false);
  assert.equal(theme.textContent, "Dark theme");
});

test("the bootstrap consumes the token fragment before parsing or requesting", async () => {
  const harness = createWebClient({
    responses: [uiSnapshot()],
    hash: `#token=${TOKEN}`,
  });
  await harness.start();

  // The fragment is replaced first, then the request is made, then the address
  // bar is parsed, then the canonical scope is installed on the same entry: the
  // token cannot reach either step, and the bootstrap adds no history entry.
  assert.deepEqual(kinds(harness.events), [
    "replaceState",
    "fetch",
    "fetch",
    "parse",
    "replaceState",
    "socket",
  ]);
  assert.equal(kinds(harness.events).includes("hashAssign"), false);
  for (const hash of harness.routeParses()) {
    assert.equal(hash.includes("token"), false, hash);
  }
  assert.equal(harness.location.hash.includes("token"), false);
  assert.equal(harness.replacements() > 0, true);

  // The one-time token is exchanged; only the runtime capability reaches the report API.
  assert.deepEqual(harness.fetches(), [
    { url: "/api/v1/ui-session", authorization: `Bearer ${TOKEN}` },
    {
      url: "/api/v1/ui",
      authorization: `Bearer ${RUNTIME_CAPABILITY}`,
    },
  ]);
  // The applied route is canonical, and its scope is the DTO's own initial scope.
  assert.equal(harness.location.hash, "#/current/overview?scope=tree");
  assert.equal(harness.element("title").textContent, "A session, in focus.");
});

test("bootstrap exchanges once and subscribes with the in-memory capability and ETag", async () => {
  const harness = createWebClient({
    hash: `#token=${TOKEN}`,
    responses: [uiSnapshot()],
    etags: [ETAG_1],
    capability: RUNTIME_CAPABILITY,
  });
  await harness.start();

  assert.deepEqual(harness.fetchRequests(), [
    {
      url: "/api/v1/ui-session",
      method: "POST",
      authorization: `Bearer ${TOKEN}`,
    },
    {
      url: "/api/v1/ui",
      method: "GET",
      authorization: `Bearer ${RUNTIME_CAPABILITY}`,
    },
  ]);
  assert.equal(harness.location.hash.includes(TOKEN), false);
  assert.equal(
    harness.fetchRequests().some(({ url }) => url.includes(TOKEN)),
    false,
  );
  assert.deepEqual(harness.socketUrls(), [
    "ws://127.0.0.1:1234/api/v1/ui-live",
  ]);
  harness.openSocket();
  assert.deepEqual(JSON.parse(harness.socketMessages()[0] ?? "null"), {
    type: "subscribe",
    capability: RUNTIME_CAPABILITY,
    etag: ETAG_1,
    range: "",
  });
  assert.equal(harness.socketMessages()[0]?.includes(TOKEN), false);
  assert.deepEqual(harness.storageWrites(), []);
  assert.deepEqual(harness.cookieWrites(), []);
});

test("live subscriptions reuse the normalized range of each full snapshot", async () => {
  const harness = createWebClient({
    hash: `#token=${TOKEN}`,
    responses: [uiSnapshot(), uiSnapshot()],
    etags: [ETAG_1, ETAG_2],
  });
  await harness.start();

  harness.location.hash = "#/current/overview?scope=tree&preset=7&q=local-only";
  harness.hashchange();
  await settle();

  assert.deepEqual(harness.fetchRequests().at(-1), {
    url: "/api/v1/ui?preset=7",
    method: "GET",
    authorization: `Bearer ${RUNTIME_CAPABILITY}`,
  });
  assert.equal(harness.socketCount(), 2);
  harness.openSocket(1);
  assert.deepEqual(JSON.parse(harness.socketMessages().at(-1) ?? "null"), {
    type: "subscribe",
    capability: RUNTIME_CAPABILITY,
    etag: ETAG_2,
    range: "preset=7",
  });
});

test("explicit refresh remains a full snapshot and resubscribes with its ETag", async () => {
  const harness = createWebClient({
    hash: `#token=${TOKEN}`,
    responses: [uiSnapshot(), uiSnapshot()],
    etags: [ETAG_1, ETAG_2],
  });
  await harness.start();
  harness.openSocket();
  harness.receiveSocket({ type: "ready", etag: ETAG_1 });
  harness.click(harness.element("refresh"));
  await settle();

  assert.equal(harness.fetchRequests().length, 3);
  assert.deepEqual(harness.fetchRequests().at(-1), {
    url: "/api/v1/ui",
    method: "GET",
    authorization: `Bearer ${RUNTIME_CAPABILITY}`,
  });
  assert.equal(harness.socketCount(), 2);
  harness.openSocket(1);
  assert.equal(
    JSON.parse(harness.socketMessages().at(-1) ?? "null").etag,
    ETAG_2,
  );
});

test("malformed live snapshots and deltas preserve last good state and recover by HTTP", async () => {
  for (const malformed of ["snapshot", "delta"] as const) {
    const initial = uiSnapshot();
    const harness = createWebClient({
      hash: `#token=${TOKEN}`,
      responses: [initial],
      etags: [ETAG_1],
    });
    await harness.start();
    harness.openSocket();
    harness.receiveSocket({ type: "ready", etag: ETAG_1 });
    const before = harness.element("view").textContent;
    const incoming = uiSnapshot();
    if (malformed === "snapshot") {
      (incoming as unknown as { current: unknown }).current = null;
      harness.receiveSocket({
        type: "snapshot",
        etag: ETAG_2,
        snapshot: incoming,
      });
    } else {
      harness.receiveSocket({
        type: "delta",
        baseEtag: ETAG_1,
        etag: ETAG_2,
        changes: { current: null },
      });
    }
    assert.equal(harness.element("view").textContent, before);
    assert.equal(
      harness
        .fetchRequests()
        .filter(
          ({ url }) => url === "/api/v1/ui" || url.startsWith("/api/v1/ui?"),
        ).length,
      2,
    );
    await settle();
    assert.equal(harness.element("view").textContent, before);
    assert.equal(harness.socketCount(), 2);
    harness.openSocket(1);
    assert.equal(
      JSON.parse(harness.socketMessages().at(-1) ?? "null").etag,
      ETAG_1,
    );
  }
});

test("malformed nested live snapshots are rejected before commit", async () => {
  const initial = uiSnapshot();
  const harness = createWebClient({
    hash: `#token=${TOKEN}`,
    responses: [initial],
    etags: [ETAG_1],
  });
  await harness.start();
  harness.openSocket();
  harness.receiveSocket({ type: "ready", etag: ETAG_1 });

  const before = harness.element("view").textContent;
  const malformed = uiSnapshot();
  (malformed.current.tree as unknown as { availability: string }).availability =
    "unexpected";
  harness.receiveSocket({
    type: "snapshot",
    etag: ETAG_2,
    snapshot: malformed,
  });

  assert.equal(
    harness.fetchRequests().filter(({ url }) => url === "/api/v1/ui").length,
    2,
    "invalid nested DTO must recover through a full HTTP snapshot",
  );
  assert.equal(harness.element("view").textContent, before);
  await settle();
  assert.equal(harness.element("view").textContent, before);
});

test("failed live rendering restores the last good page before recovery", async () => {
  const initial = uiSnapshot();
  const harness = createWebClient({
    hash: `#token=${TOKEN}`,
    responses: [initial],
    etags: [ETAG_1],
  });
  await harness.start();
  harness.openSocket();
  harness.receiveSocket({ type: "ready", etag: ETAG_1 });

  const before = {
    title: harness.element("title").textContent,
    tabs: harness.element("tabs").textContent,
    view: harness.element("view").textContent,
    hash: harness.location.hash,
  };
  const output = harness.element("view");
  const replaceChildren = output.replaceChildren.bind(output);
  let failOnce = true;
  output.replaceChildren = (...nodes) => {
    if (failOnce) {
      failOnce = false;
      throw new Error("injected render failure");
    }
    replaceChildren(...nodes);
  };

  const incoming = uiSnapshot();
  incoming.current.tree.capabilities = ["tools"];
  harness.receiveSocket({
    type: "snapshot",
    etag: ETAG_2,
    snapshot: incoming,
  });

  assert.equal(harness.element("title").textContent, before.title);
  assert.equal(harness.element("tabs").textContent, before.tabs);
  assert.equal(harness.element("view").textContent, before.view);
  assert.equal(harness.location.hash, before.hash);
  assert.equal(
    harness.fetchRequests().filter(({ url }) => url === "/api/v1/ui").length,
    2,
  );
  await settle();
  assert.equal(harness.element("title").textContent, before.title);
  assert.equal(harness.element("view").textContent, before.view);
});

test("malformed HTTP recovery preserves the last good report", async () => {
  const initial = uiSnapshot();
  const malformed = uiSnapshot();
  (malformed.current.tree as unknown as { availability: string }).availability =
    "unexpected";
  const harness = createWebClient({
    hash: `#token=${TOKEN}`,
    responses: [initial, malformed],
    etags: [ETAG_1, ETAG_2],
  });
  await harness.start();
  harness.openSocket();
  harness.receiveSocket({ type: "ready", etag: ETAG_1 });

  const before = harness.element("view").textContent;
  harness.receiveSocket({
    type: "delta",
    baseEtag: ETAG_1,
    etag: ETAG_2,
    changes: { current: null },
  });
  await settle();

  assert.equal(harness.element("view").textContent, before);
  assert.equal(harness.socketCount(), 1);
  assert.deepEqual(harness.timerDelays(), [1_000]);
});

test("failed HTTP rendering restores the last good page", async () => {
  const initial = uiSnapshot();
  const incoming = uiSnapshot();
  incoming.current.tree.capabilities = ["tools"];
  const harness = createWebClient({
    hash: `#token=${TOKEN}`,
    responses: [initial, incoming],
    etags: [ETAG_1, ETAG_2],
  });
  await harness.start();

  const before = {
    title: harness.element("title").textContent,
    tabs: harness.element("tabs").textContent,
    view: harness.element("view").textContent,
    hash: harness.location.hash,
  };
  const output = harness.element("view");
  const replaceChildren = output.replaceChildren.bind(output);
  let failOnce = true;
  output.replaceChildren = (...nodes) => {
    if (failOnce) {
      failOnce = false;
      throw new Error("injected HTTP render failure");
    }
    replaceChildren(...nodes);
  };
  harness.click(harness.element("refresh"));
  await settle();

  assert.equal(harness.element("title").textContent, before.title);
  assert.equal(harness.element("tabs").textContent, before.tabs);
  assert.equal(harness.element("view").textContent, before.view);
  assert.equal(harness.location.hash, before.hash);
});

test("live snapshots refresh known session IDs and removed IDs are rejected", async () => {
  const initial = uiSnapshot();
  const member = initial.history.sessions.find(
    (session) => session.sessionId === "session-a",
  );
  if (member?.view?.report === undefined) {
    throw new Error("fixture must publish an available session");
  }
  const incoming = {
    ...initial,
    history: {
      ...initial.history,
      sessions: [
        ...initial.history.sessions,
        {
          ...member,
          sessionId: "live-session",
          view: {
            ...member.view,
            report: { ...member.view.report, sessionId: "live-session" },
          },
        },
      ],
    },
  };
  const harness = createWebClient({
    hash: `#token=${TOKEN}`,
    responses: [initial],
    etags: [ETAG_1],
    historyPages: [
      historyPage(incoming.history.sessions, null, null),
      historyPage(
        incoming.history.sessions.filter(
          (session) => session.sessionId !== "live-session",
        ),
        null,
        null,
      ),
    ],
  });
  await harness.start();
  harness.openSocket();
  harness.receiveSocket({ type: "ready", etag: ETAG_1 });
  harness.receiveSocket({ type: "snapshot", etag: ETAG_2, snapshot: incoming });

  harness.location.hash = "#/history/overview?session=live-session";
  harness.hashchange();
  await settle();
  assert.equal(
    harness.location.hash,
    "#/history/overview?session=live-session",
  );
  assert.equal(harness.element("breadcrumb").textContent, "live-session");

  harness.receiveSocket({
    type: "delta",
    baseEtag: ETAG_2,
    etag: ETAG_3,
    changes: {
      history: {
        ...incoming.history,
        sessions: incoming.history.sessions.filter(
          (session) => session.sessionId !== "live-session",
        ),
      },
    },
  });
  await settle();
  assert.equal(harness.location.hash, "#/history/overview");
  assert.notEqual(harness.element("breadcrumb").textContent, "live-session");
});

test("live deltas expose links for newly published model IDs", async () => {
  const initial = uiSnapshot();
  const incoming = uiSnapshot();
  const range = incoming.current.tree.range;
  const report = incoming.current.tree.report;
  const rangeModel = range?.models[0];
  const reportModel = report?.models[0];
  if (
    range === undefined ||
    report === undefined ||
    rangeModel === undefined ||
    reportModel === undefined
  ) {
    throw new Error("fixture must publish a model in the tree range");
  }
  range.models = [
    ...range.models,
    { ...rangeModel, provider: "live", model: "delta" },
  ];
  report.models = [
    ...report.models,
    { ...reportModel, provider: "live", model: "delta" },
  ];
  const harness = createWebClient({
    hash: `#token=${TOKEN}`,
    responses: [initial],
    etags: [ETAG_1],
  });
  await harness.start();
  harness.openSocket();
  harness.receiveSocket({ type: "ready", etag: ETAG_1 });
  harness.receiveSocket({
    type: "delta",
    baseEtag: ETAG_1,
    etag: ETAG_2,
    changes: { current: incoming.current },
  });
  harness.location.hash = "#/current/llm?scope=tree";
  harness.hashchange();

  const liveLink = harness
    .element("view")
    .querySelectorAll("a")
    .find((link) => link.dataset.entity === "model:live/delta");
  assert.notEqual(liveLink, undefined);
  harness.click(liveLink as StubElement);
  assert.equal(
    harness.location.hash,
    (liveLink as StubElement).attributes.href,
  );
  assert.equal(harness.activeElement()?.dataset.entity, "model:live/delta");
});

test("live deltas reconcile added and withdrawn tab capabilities", async () => {
  const initial = uiSnapshot();
  initial.initialScope = "active";
  initial.current.active.capabilities = [];
  const harness = createWebClient({
    hash: `#token=${TOKEN}`,
    responses: [initial],
    etags: [ETAG_1],
  });
  await harness.start();
  harness.openSocket();
  harness.receiveSocket({ type: "ready", etag: ETAG_1 });
  assert.deepEqual(visibleTabs(harness), []);

  const available = uiSnapshot();
  available.current.active.capabilities = ALL_TABS;
  harness.receiveSocket({
    type: "delta",
    baseEtag: ETAG_1,
    etag: ETAG_2,
    changes: { current: available.current },
  });
  assert.deepEqual(visibleTabs(harness), ALL_TABS);
  assert.equal(currentTab(harness), "overview");

  harness.location.hash = "#/current/llm?scope=active";
  harness.hashchange();
  assert.equal(currentTab(harness), "llm");
  const withdrawn = uiSnapshot();
  withdrawn.current.active.capabilities = ["overview"];
  harness.receiveSocket({
    type: "delta",
    baseEtag: ETAG_2,
    etag: ETAG_3,
    changes: { current: withdrawn.current },
  });
  assert.deepEqual(visibleTabs(harness), ["overview"]);
  assert.equal(currentTab(harness), "overview");
  assert.equal(harness.location.hash, "#/current/overview?scope=active");
  assert.equal(harness.element("route-notice").hidden, false);
  assert.equal(
    harness.element("route-notice").textContent,
    "That view isn't available here.",
  );
});

test("file snapshots do not exchange a capability or open a live channel", async () => {
  const harness = createWebClient({
    protocol: "file:",
    hash: `#token=${TOKEN}`,
    responses: [uiSnapshot()],
  });
  await harness.start();
  assert.equal(
    harness.fetchRequests().some(({ method }) => method === "POST"),
    false,
  );
  assert.equal(harness.socketCount(), 0);
});

test("a matching live delta replaces only its DTO section without an HTTP load", async () => {
  const first = uiSnapshot();
  const changed = uiSnapshot();
  if (changed.current.tree.report === undefined) {
    throw new Error("fixture must carry the tree report");
  }
  changed.current.tree.report.compactionCount = 42;
  const harness = createWebClient({
    hash: `#token=${TOKEN}`,
    responses: [first],
    etags: [ETAG_1],
  });
  await harness.start();
  harness.openSocket();
  harness.receiveSocket({ type: "ready", etag: ETAG_1 });
  const renders = harness.renders();

  harness.receiveSocket({
    type: "delta",
    baseEtag: ETAG_1,
    etag: ETAG_2,
    changes: { current: changed.current },
  });

  assert.equal(harness.fetchRequests().length, 2);
  assert.equal(harness.renders() > renders, true);
  assert.equal(harness.element("loading").hidden, true);
  assert.equal(
    metrics(harness).some(
      (card) => card.includes("Compactions") && card.includes("42"),
    ),
    true,
  );
  assert.equal(harness.element("live-status").textContent, "Live");
});

test("live deltas preserve sort focus across unrelated and same-view updates", async () => {
  const first = uiSnapshot();
  const unrelated = uiSnapshot();
  unrelated.global.trackedSessions = 999;
  const changed = uiSnapshot();
  if (changed.current.tree.report === undefined) {
    throw new Error("fixture must carry the tree report");
  }
  changed.current.tree.report.compactionCount = 42;
  const harness = createWebClient({
    hash: `#token=${TOKEN}`,
    responses: [first],
    etags: [ETAG_1],
  });
  await harness.start();
  harness.location.hash = "#/current/tools?scope=tree";
  harness.hashchange();
  harness.openSocket();
  harness.receiveSocket({ type: "ready", etag: ETAG_1 });

  harness.element("sort").focus();
  harness.receiveSocket({
    type: "delta",
    baseEtag: ETAG_1,
    etag: ETAG_2,
    changes: { global: unrelated.global },
  });
  assert.ok(
    harness.activeElement() === harness.element("sort"),
    "live delta should retain focus on the sort selector",
  );

  harness.receiveSocket({
    type: "delta",
    baseEtag: ETAG_2,
    etag: ETAG_3,
    changes: { current: changed.current },
  });
  assert.ok(
    harness.activeElement() === harness.element("sort"),
    "same-view delta should retain focus on the sort selector",
  );
});

test("live snapshots preserve focus on non-search view controls", async () => {
  const first = uiSnapshot();
  const unrelated = uiSnapshot();
  unrelated.global.trackedSessions = 999;
  const harness = createWebClient({
    hash: `#token=${TOKEN}`,
    responses: [first],
    etags: [ETAG_1],
  });
  await harness.start();
  harness.location.hash = "#/history/overview";
  harness.hashchange();
  await settle();
  harness.openSocket();
  harness.receiveSocket({ type: "ready", etag: ETAG_1 });
  const control = harness
    .element("view")
    .querySelectorAll("button")
    .find((button) => button.dataset.filter === "availableOnly");
  assert.notEqual(control, undefined);
  (control as StubElement).focus();

  harness.receiveSocket({
    type: "delta",
    baseEtag: ETAG_1,
    etag: ETAG_2,
    changes: { global: unrelated.global },
  });
  const restored = harness
    .element("view")
    .querySelectorAll("button")
    .find((button) => button.dataset.filter === "availableOnly");
  assert.ok(
    harness.activeElement() === restored,
    "live delta should retain focus on the available-only button",
  );

  harness.receiveSocket({ type: "snapshot", etag: ETAG_3, snapshot: first });
  await settle();
  const afterSnapshot = harness
    .element("view")
    .querySelectorAll("button")
    .find((button) => button.dataset.filter === "availableOnly");
  assert.ok(
    harness.activeElement() === afterSnapshot,
    "live snapshot should retain focus on the available-only button",
  );
});

test("live updates preserve focus on repeated Copy ID controls", async () => {
  const first = uiSnapshot();
  const unrelated = uiSnapshot();
  unrelated.global.trackedSessions = 999;
  const harness = createWebClient({
    hash: `#token=${TOKEN}`,
    responses: [first, uiSnapshot()],
    etags: [ETAG_1, ETAG_2],
  });
  await harness.start();
  harness.location.hash = "#/history/overview";
  harness.hashchange();
  await settle();
  const reveal = harness
    .element("view")
    .querySelectorAll("button")
    .find((button) => button.dataset.filter === "availableOnly");
  if (reveal === undefined)
    throw new Error("history reveal control is missing");
  harness.click(reveal);
  harness.openSocket();
  harness.receiveSocket({ type: "ready", etag: ETAG_1 });

  const copyButtons = (): StubElement[] =>
    harness
      .element("view")
      .querySelectorAll("button")
      .filter((button) => button.dataset.copyId !== undefined);
  assert.equal(copyButtons().length, 2);
  const copyButton = (): StubElement | undefined =>
    copyButtons().find((button) =>
      button.getAttribute("aria-label")?.endsWith("session-a"),
    );
  const focusCopyButton = (): void => {
    const button = copyButton();
    if (button === undefined)
      throw new Error("session-a copy button is missing");
    button.focus();
  };
  const assertCopyButtonFocus = (message: string): void => {
    assert.ok(harness.activeElement() === copyButton(), message);
  };

  focusCopyButton();
  harness.receiveSocket({
    type: "delta",
    baseEtag: ETAG_1,
    etag: ETAG_2,
    changes: { global: unrelated.global },
  });
  assertCopyButtonFocus(
    "a delta should retain focus on the session-a copy button",
  );

  harness.receiveSocket({ type: "snapshot", etag: ETAG_3, snapshot: first });
  assertCopyButtonFocus(
    "a snapshot should retain focus on the session-a copy button",
  );

  focusCopyButton();
  harness.receiveSocket({
    type: "delta",
    baseEtag: ETAG_1,
    etag: ETAG_2,
    changes: { global: unrelated.global },
  });
  await settle();
  assertCopyButtonFocus(
    "quiet HTTP resynchronization should retain focus on the session-a copy button",
  );
});

test("a mismatched live delta recovers quietly without losing view focus", async () => {
  const harness = createWebClient({
    hash: `#token=${TOKEN}`,
    responses: [uiSnapshot(), uiSnapshot()],
    etags: [ETAG_1, ETAG_2],
  });
  await harness.start();
  harness.location.hash = "#/current/tools?scope=tree";
  harness.hashchange();
  await settle();
  harness.openSocket();
  harness.receiveSocket({ type: "ready", etag: ETAG_1 });
  harness.element("sort").focus();

  harness.receiveSocket({
    type: "delta",
    baseEtag: ETAG_3,
    etag: ETAG_3,
    changes: { current: uiSnapshot().current },
  });
  await settle();

  assert.ok(
    harness.activeElement() === harness.element("sort"),
    "quiet HTTP resynchronization should restore focus to the sort selector",
  );
  assert.deepEqual(harness.fetchRequests().slice(-1), [
    {
      url: "/api/v1/ui",
      method: "GET",
      authorization: `Bearer ${RUNTIME_CAPABILITY}`,
    },
  ]);
  assert.equal(harness.element("loading").hidden, true);
  assert.notEqual(
    harness.element("announcement").textContent,
    "Loading report…",
  );
  assert.equal(harness.socketCount(), 2);
  harness.openSocket(1);
  assert.deepEqual(JSON.parse(harness.socketMessages().at(-1) ?? "null"), {
    type: "subscribe",
    capability: RUNTIME_CAPABILITY,
    etag: ETAG_2,
    range: "",
  });
});

test("live reconnect uses the last ETag with capped exponential delays", async () => {
  const harness = createWebClient({
    hash: `#token=${TOKEN}`,
    responses: [uiSnapshot()],
    etags: [ETAG_1],
  });
  await harness.start();
  harness.openSocket();
  harness.receiveSocket({ type: "ready", etag: ETAG_1 });

  const expected = [1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000];
  for (let index = 0; index < expected.length; index += 1) {
    harness.closeSocket(1006, "temporary disconnect", index);
    assert.equal(harness.fireNextTimer(), expected[index]);
    const reconnect = harness.socketCount() - 1;
    harness.openSocket(reconnect);
    const subscribe = JSON.parse(harness.socketMessages().at(-1) ?? "null");
    assert.equal(subscribe.etag, ETAG_1);
  }
  assert.deepEqual(harness.timerDelays(), expected);
});

test("terminal live closes retain the report and do not reconnect", async () => {
  for (const code of [1001, 4401]) {
    const harness = createWebClient({
      hash: `#token=${TOKEN}`,
      responses: [uiSnapshot()],
      etags: [ETAG_1],
    });
    await harness.start();
    harness.openSocket();
    const renders = harness.renders();
    harness.closeSocket(code, "terminal", 0);
    assert.equal(harness.element("live-status").hidden, false);
    assert.equal(
      harness
        .element("live-status")
        .textContent.toLowerCase()
        .includes("stale"),
      true,
    );
    assert.equal(harness.renders(), renders);
    assert.deepEqual(harness.timerDelays(), []);
    assert.equal(harness.element("view").children.length > 0, true);
  }
});

test("the shell exposes one hidden, atomic live status landmark", () => {
  const shell = WEB_ASSETS.shell;
  assert.match(
    shell,
    /id="live-status"[^>]*role="status"[^>]*aria-atomic="true"[^>]*hidden/,
  );
  assert.equal((shell.match(/role="status"/g) ?? []).length, 2);
});

test("a token is never accepted from a query, storage, or a cookie", async () => {
  const harness = createWebClient({
    responses: [uiSnapshot()],
    hash: "#/current/overview?scope=tree&token=SECRET",
  });
  await harness.start();
  // A token in the fragment's query parameters authenticates nothing, and the
  // unknown parameter is not echoed into the address bar either.
  assert.deepEqual(harness.fetches(), [
    { url: "/api/v1/ui", authorization: "" },
  ]);
  assert.equal(harness.location.hash, "#/current/overview?scope=tree");
  // Both storages exist and recorded nothing: the page's own scratch space
  // carries no credential surface at all.
  assert.deepEqual(harness.storageWrites(), []);
});

test("a range intent is the only query the client sends", async () => {
  const harness = createWebClient({
    responses: [uiSnapshot()],
    hash: "#/current/llm?scope=tree&preset=7&q=acme",
  });
  await harness.start();
  assert.deepEqual(harness.fetches(), [
    { url: "/api/v1/ui?preset=7", authorization: "" },
  ]);
  // The route names the tab, the scope and the table query; the request does not.
  assert.equal(
    harness.location.hash,
    "#/current/llm?scope=tree&preset=7&q=acme",
  );
  assert.equal(harness.element("title").textContent, "A session, in focus.");
  assert.equal(tabLink(harness, "llm").attributes["aria-current"], "page");
});

test("the loading and error landmarks report the request state", async () => {
  const deferred = createWebClient({
    responses: [uiSnapshot()],
    deferFetch: true,
  });
  const started = deferred.start();
  assert.equal(deferred.element("loading").hidden, false);
  assert.equal(deferred.element("error").hidden, true);
  // The loading window reuses the notice the reader already knows, states what
  // is loading, and speaks once through the one live region. The applied route
  // replaces that message when the payload lands.
  assert.equal(deferred.element("loading").className.includes("notice"), true);
  const copy = createTranslator("en")("state.loading");
  assert.equal(deferred.element("loading-title").textContent, copy);
  assert.equal(deferred.element("announcement").textContent, copy);
  deferred.releaseFetch();
  await started;
  assert.equal(deferred.element("loading").hidden, true);
  assert.equal(deferred.element("error").hidden, true);
  assert.equal(
    deferred.element("announcement").textContent.startsWith("Current session"),
    true,
  );
  assert.equal(deferred.element("title").textContent, "A session, in focus.");

  // A boundary failure renders bounded copy, never the transport's own text.
  const failed = createWebClient({
    responses: [uiSnapshot()],
    fetchFailure: "http",
  });
  await failed.start();
  assert.equal(failed.element("error").hidden, false);
  assert.equal(failed.element("loading").hidden, true);
  assert.equal(failed.element("view").children.length, 0);
  const detail = failed.element("error-detail").textContent;
  assert.equal(detail.length > 0, true);
  assert.equal(
    /TypeError|Failed to fetch|401|Unauthorized/.test(detail),
    false,
  );

  // Retry is a real request, and a still-failing boundary keeps the state.
  failed.click(failed.element("retry"));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(failed.fetches().length, 2);
  assert.equal(failed.element("error").hidden, false);
});

test("the resolved theme is in the first paint, before any payload arrives", async () => {
  // The shell the server serves already carries the resolved theme, so the
  // reader's theme is on screen before the report exists, and the control
  // already agrees with the document it is on.
  const darkHarness = createWebClient({
    theme: "dark",
    responses: [uiSnapshot()],
    deferFetch: true,
  });
  const darkStarted = darkHarness.start();
  assert.equal(darkHarness.body().className.includes("theme-dark"), true);
  assert.equal(darkHarness.element("theme").textContent, "Light theme");
  assert.equal(
    darkHarness.element("theme").attributes["aria-pressed"],
    undefined,
  );
  darkHarness.releaseFetch();
  await darkStarted;
  assert.equal(darkHarness.body().className.includes("theme-dark"), true);
  assert.deepEqual(darkHarness.storageWrites(), []);

  // The same document in the other theme, and a reload of it: the resolved
  // preference paints again, nothing is persisted, and the toggle still means
  // the document it is on.
  const light = uiSnapshot();
  light.theme = "light";
  const lightHarness = createWebClient({ theme: "light", responses: [light] });
  await lightHarness.start();
  assert.equal(lightHarness.body().className.includes("theme-dark"), false);
  assert.equal(lightHarness.element("theme").textContent, "Dark theme");
  assert.equal(
    lightHarness.element("theme").attributes["aria-pressed"],
    undefined,
  );
  assert.deepEqual(lightHarness.storageWrites(), []);
  lightHarness.click(lightHarness.element("theme"));
  assert.equal(lightHarness.body().className.includes("theme-dark"), true);
  assert.equal(lightHarness.element("theme").textContent, "Light theme");
  assert.equal(
    lightHarness.element("theme").attributes["aria-pressed"],
    undefined,
  );
  assert.deepEqual(lightHarness.storageWrites(), []);
});

test("the header refresh re-reads the report without moving the reader", async () => {
  const first = uiSnapshot();
  const second = uiSnapshot();
  if (second.current.tree.range?.resolved === undefined) {
    throw new Error("fixture must carry a tree range");
  }
  second.current.tree.range.resolved = {
    preset: 7,
    from: "2026-01-27",
    to: "2026-02-02",
  };
  const harness = createWebClient({
    responses: [first, second],
    hash: "#/current/llm?scope=tree&q=acme",
  });
  await harness.start();
  assert.equal(harness.element("range-name").textContent, "Custom range");
  const refresh = harness.element("refresh");
  // The control names itself, and it is a request rather than a route.
  assert.equal(refresh.attributes["aria-label"], "Refresh");
  harness.click(refresh);
  await settle();

  // The one request the route already makes, with the range the address bar
  // already carries: a refresh sends no new intent.
  assert.deepEqual(harness.fetches(), [
    { url: "/api/v1/ui", authorization: "" },
    { url: "/api/v1/ui", authorization: "" },
  ]);
  // The new payload is what the page now shows, and the reader is still on the
  // same tab, table query and scope.
  assert.equal(harness.element("range-name").textContent, "Last 7 days");
  assert.equal(
    harness.element("range-dates").textContent,
    "2026-01-27 → 2026-02-02",
  );
  assert.equal(harness.location.hash, "#/current/llm?scope=tree&q=acme");
  assert.equal(currentTab(harness), "llm");
  assert.equal(harness.element("search").value, "acme");

  // A refresh the boundary fails reports the failure rather than inventing an
  // empty report, and it stays a request the page survived.
  const broken = createWebClient({
    responses: [uiSnapshot()],
    hash: "",
    fetchFailure: "http",
  });
  await broken.start();
  assert.equal(broken.element("error").hidden, false);
  broken.click(broken.element("refresh"));
  await settle();
  assert.equal(broken.fetches().length, 2);
  assert.equal(broken.element("error").hidden, false);
  assert.equal(broken.element("view").children.length, 0);
});

test("a superseded refresh never publishes its older payload", async () => {
  const older = uiSnapshot();
  const newer = uiSnapshot();
  if (newer.current.tree.range?.resolved === undefined) {
    throw new Error("fixture must carry a tree range");
  }
  newer.current.tree.range.resolved = {
    preset: 7,
    from: "2026-01-27",
    to: "2026-02-02",
  };
  // Two requests the test answers itself, so the first click's answer can be
  // delivered after the second click's.
  const answers: ((snapshot: InspectorUiSnapshot) => void)[] = [];
  const harness = createWebClient({
    hash: "",
    globals: {
      fetch: () =>
        new Promise((resolve) => {
          answers.push((snapshot) =>
            resolve({ ok: true, status: 200, json: async () => snapshot }),
          );
        }),
    },
  });
  const started = harness.start();
  assert.equal(answers.length, 1);
  harness.click(harness.element("refresh"));
  assert.equal(answers.length, 2);

  // The second click answers first. It is the newest request, so it publishes
  // and renders.
  answers[1](newer);
  await settle();
  assert.equal(harness.element("range-name").textContent, "Last 7 days");
  const renders = harness.renders();

  // The first click answers late. A newer payload is already on the page, so
  // the older one is dropped instead of overwriting it.
  answers[0](older);
  await settle();
  assert.equal(harness.element("range-name").textContent, "Last 7 days");
  assert.equal(harness.renders(), renders);
  await started;
});

/**
 * One turn of the event loop: a range change is a request, so the render that
 * follows it lands after the response the harness already has in hand.
 */
async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

// ---------------------------------------------------------------------------
// client.js: state, navigation, and rendering
// ---------------------------------------------------------------------------

/** One sidebar link, by the section it navigates to. */
function navLink(harness: Harness, section: string): StubElement {
  const link = harness
    .element("navigation")
    .querySelectorAll("a")
    .find((candidate) => candidate.dataset.section === section);
  if (link === undefined) throw new Error(`no sidebar link for ${section}`);
  return link;
}

/** One tab link, by the tab it navigates to. */
function tabLink(harness: Harness, tab: string): StubElement {
  const link = harness
    .element("tabs")
    .querySelectorAll("a")
    .find((candidate) => candidate.dataset.tab === tab);
  if (link === undefined) throw new Error(`no tab link for ${tab}`);
  return link;
}

/** The visible tab set, in the order the client renders it. */
function visibleTabs(harness: Harness): (string | undefined)[] {
  return harness
    .element("tabs")
    .querySelectorAll("a")
    .map((link) => link.dataset.tab);
}

/** The sort option the client marked selected; `selected` is render output. */
function selectedSort(harness: Harness): string | undefined {
  return harness
    .element("sort")
    .querySelectorAll("option")
    .find((option) => option.selected)?.value;
}

/** The tab the client marked current; `aria-current` is render output. */
function currentTab(harness: Harness): string | undefined {
  return harness
    .element("tabs")
    .querySelectorAll("a")
    .find((link) => link.attributes["aria-current"] === "page")?.dataset.tab;
}

/** One control of a rendered group, by the data attribute it carries. */
function control(
  harness: Harness,
  group: string,
  attribute: string,
  value: string,
): StubElement {
  const found = harness
    .element(group)
    .querySelectorAll("button")
    .find((button) => button.dataset[attribute] === value);
  if (found === undefined) throw new Error(`no ${attribute}=${value} control`);
  return found;
}

/** The overview metric cards, as the text a reader sees. */
function metrics(harness: Harness): string[] {
  return harness
    .element("view")
    .querySelectorAll(".metric")
    .map((metric) => harness.texts(metric).join(" "));
}

type Harness = ReturnType<typeof createWebClient>;

test("History and Global share card order and never show a label as a value", async () => {
  const snapshot = uiSnapshot();
  // Observed on a real project: every inspected session unavailable.
  const none = {
    cost: "metric.cost",
    tokens: "metric.tokens",
    usageUnavailable: true,
    sessions: "coverage.sessionsLimited",
  } as const;
  snapshot.history.usageLabels = none;
  snapshot.global.usageLabels = none;
  const harness = createWebClient({ responses: [snapshot] });
  await harness.start();
  const titles = (cards: string[]) => cards.map((card) => card.split(" ")[0]);

  harness.location.hash = "#/history/overview";
  harness.hashchange();
  await settle();
  const history = metrics(harness);
  harness.location.hash = "#/global/overview";
  harness.hashchange();
  await settle();
  const global = metrics(harness);

  for (const cards of [history, global]) {
    assert.match(cards[0] ?? "", /^Native cost Unavailable /);
    assert.match(cards[1] ?? "", /^Total tokens Unavailable /);
    assert.match(cards[2] ?? "", /^Observed days /);
    assert.equal(cards.join(" ").includes("Known"), false);
  }
  // The scope's own card comes last: Generations for History, sessions for Global.
  assert.deepEqual(titles(history), [
    "Native",
    "Total",
    "Observed",
    "Generations",
  ]);
  // Global's Environment inventory cards follow in their own section.
  assert.deepEqual(titles(global).slice(0, 4), [
    "Native",
    "Total",
    "Observed",
    "Tracked",
  ]);
});

test("an empty Errors tab says observed zero, an unavailable range says unavailable", async () => {
  const observed = uiSnapshot();
  const range = observed.current.tree.range;
  assert.ok(range !== undefined);
  range.errors = [];
  const zero = createWebClient({
    responses: [observed],
    hash: "#/current/errors?scope=tree",
  });
  await zero.start();
  const zeroText = zero.texts(zero.element("view")).join(" ");
  assert.equal(zeroText.includes(CATALOG["observed.zero"]), true);
  assert.equal(zeroText.includes(CATALOG["unavailable.title"]), false);
  assert.equal(zeroText.includes(CATALOG["errors.none"]), true);

  const missing = uiSnapshot();
  delete (missing.current.tree as { range?: unknown }).range;
  const none = createWebClient({
    responses: [missing],
    hash: "#/current/errors?scope=tree",
  });
  await none.start();
  const noneText = none.texts(none.element("view")).join(" ");
  assert.equal(noneText.includes(CATALOG["observed.zero"]), false);
});

test("the brand names the build's version", async () => {
  const harness = createWebClient({ responses: [uiSnapshot()] });
  await harness.start();
  const manifest = JSON.parse(
    readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
  ) as { version: string };
  assert.equal(harness.element("version").textContent, `v${manifest.version}`);
});

test("tab navigation supports browser DOM collections", async () => {
  const harness = createWebClient({ responses: [uiSnapshot()] });
  await harness.start();
  const tabs = harness.element("tabs");
  const querySelectorAll = tabs.querySelectorAll.bind(tabs);
  tabs.querySelectorAll = (selector) => {
    const result = querySelectorAll(selector);
    if (selector === "a") {
      // NodeList has forEach but does not inherit Array.prototype.filter.
      Object.defineProperty(result, "filter", { value: undefined });
    }
    return result;
  };
  // A native click focuses its link before the delegated navigation handler
  // rebuilds the tab strip.
  tabLink(harness, "overview").focus();
  harness.click(tabLink(harness, "llm"));
  assert.equal(currentTab(harness), "llm");
});

test("one navigation renders once, however many events report it", async () => {
  const harness = createWebClient({ responses: [uiSnapshot()] });
  await harness.start();
  const before = harness.renders();

  harness.click(navLink(harness, "history"));
  await settle();
  assert.equal(harness.element("title").textContent, "Pick up the trail.");
  assert.equal(harness.location.hash, "#/history/overview");
  assert.equal(harness.renders() - before, 1);

  // The browser reports the hash it just changed, and popstate too: the applied
  // key is unchanged, so neither event renders again (or asks the API again).
  harness.hashchange();
  harness.popstate();
  assert.equal(harness.renders() - before, 1);
  assert.equal(
    harness
      .fetchRequests()
      .filter(({ url }) => url.startsWith("/api/v1/reports/sessions")).length,
    1,
  );
});

test("a retired tab id coerces to the section default with one bounded notice", async () => {
  // The LLM merge retired two route ids. A link or bookmark that still names
  // one lands on the section default, with the same bounded notice any other
  // capability this document cannot honour gets.
  for (const retired of ["models", "agents"]) {
    const harness = createWebClient({
      responses: [uiSnapshot()],
      hash: `#/current/${retired}?scope=tree`,
    });
    await harness.start();
    assert.equal(harness.location.hash, "#/current/overview?scope=tree");
    assert.equal(currentTab(harness), "overview");
    assert.equal(harness.element("route-notice").hidden, false);
    assert.equal(
      harness.element("route-notice").textContent,
      "That view isn't available here.",
    );
  }
});

test("a deep link coerces a tab the section cannot render", async () => {
  const snapshot = uiSnapshot();
  const aggregate = createWebClient({
    responses: [snapshot],
    hash: "#/history/llm",
  });
  await aggregate.start();
  await settle();
  assert.deepEqual(visibleTabs(aggregate), ["overview"]);
  assert.equal(currentTab(aggregate), "overview");
  assert.equal(
    aggregate.element("route-notice").textContent,
    "That view isn't available here.",
  );

  // The same deep link against a selected session is honoured: a session detail
  // carries a full report, so LLM is a real destination.
  const detail = createWebClient({
    responses: [snapshot],
    hash: "#/history/llm?session=session-a",
  });
  await detail.start();
  await settle();
  assert.deepEqual(visibleTabs(detail), ALL_TABS);
  assert.equal(currentTab(detail), "llm");
  assert.equal(detail.element("breadcrumb").textContent, "session-a");
  assert.equal(detail.element("route-notice").hidden, true);
  // Exactly one sidebar link is current, and it is the section the route names.
  assert.equal(
    detail
      .element("navigation")
      .querySelectorAll("a")
      .filter((link) => link.attributes["aria-current"] === "page").length,
    1,
  );
  assert.equal(navLink(detail, "history").attributes["aria-current"], "page");
});

test("the current scope buttons select the DTO's own views", async () => {
  const snapshot = uiSnapshot();
  const harness = createWebClient({ responses: [snapshot], hash: "" });
  await harness.start();
  // The two scopes are distinct projections, with their own resolved ranges.
  const activeRange = snapshot.current.active.range?.resolved;
  const treeRange = snapshot.current.tree.range?.resolved;
  assert.notEqual(activeRange?.from, treeRange?.from);
  const dates = (): string => harness.element("range-dates").textContent;
  const scopeControl = (scope: string): StubElement =>
    control(harness, "scope", "scope", scope);

  // The bootstrap applies the DTO's own initial scope (tree for this fixture).
  assert.equal(harness.location.hash, "#/current/overview?scope=tree");
  assert.equal(dates(), `${treeRange?.from} → ${treeRange?.to}`);

  const active = scopeControl("active");
  harness.click(active);
  assert.equal(harness.location.hash, "#/current/overview?scope=active");
  assert.equal(dates(), `${activeRange?.from} → ${activeRange?.to}`);
  assert.equal(active.attributes["aria-pressed"], "true");

  const tree = scopeControl("tree");
  harness.click(tree);
  assert.equal(harness.location.hash, "#/current/overview?scope=tree");
  assert.equal(dates(), `${treeRange?.from} → ${treeRange?.to}`);
  assert.equal(tree.attributes["aria-pressed"], "true");
  assert.equal(active.attributes["aria-pressed"], "false");
});

test("a range selection requests one DTO even when its hashchange fires", async () => {
  const first = uiSnapshot();
  const second = uiSnapshot();
  if (second.current.tree.range?.resolved === undefined) {
    throw new Error("fixture must resolve a tree range");
  }
  second.current.tree.range.resolved = {
    preset: 7,
    from: "2026-01-27",
    to: "2026-02-02",
  };
  const harness = createWebClient({ responses: [first, second], hash: "" });
  await harness.start();
  assert.equal(
    harness.element("range-dates").textContent,
    "2026-02-01 → 2026-02-02",
  );

  const seven = control(harness, "range", "days", "7");
  harness.click(seven);
  harness.hashchange();
  assert.equal(harness.location.hash, "#/current/overview?scope=tree&preset=7");
  assert.deepEqual(
    harness.fetches().map((fetch) => fetch.url),
    ["/api/v1/ui", "/api/v1/ui?preset=7"],
  );
  await settle();
  // The figures are the second DTO's: the client resolved nothing itself.
  assert.equal(
    harness.element("range-dates").textContent,
    "2026-01-27 → 2026-02-02",
  );
  assert.equal(seven.attributes["aria-pressed"], "true");
});

test("an unparsable range intent asks for the default and says so", async () => {
  const harness = createWebClient({
    responses: [uiSnapshot()],
    hash: "#/current/overview?scope=tree&from=2026-01-01",
  });
  await harness.start();
  assert.deepEqual(harness.fetches(), [
    { url: "/api/v1/ui", authorization: "" },
  ]);
  assert.equal(
    harness.element("route-notice").textContent,
    "Range could not be restored; showing the default range.",
  );
  assert.equal(harness.element("range-notice").hidden, true);
});

test("back and forward apply the route the address bar names", async () => {
  const harness = createWebClient({ responses: [uiSnapshot()], hash: "" });
  await harness.start();
  const before = harness.renders();

  harness.click(tabLink(harness, "llm"));
  assert.equal(harness.location.hash, "#/current/llm?scope=tree");
  assert.equal(currentTab(harness), "llm");
  assert.equal(harness.renders() - before, 1);

  // Back: the browser restores the previous entry and reports it. No second
  // request is made, because the range intent did not change.
  harness.location.hash = "#/current/overview?scope=tree";
  harness.popstate();
  assert.equal(currentTab(harness), "overview");
  assert.equal(harness.renders() - before, 2);
  assert.equal(harness.fetches().length, 1);

  // Forward: the tab entry is restored as an entry of its own.
  harness.location.hash = "#/current/llm?scope=tree";
  harness.hashchange();
  assert.equal(currentTab(harness), "llm");
  assert.equal(harness.renders() - before, 3);
});

test("a discrete change pushes an entry; only search typing replaces", async () => {
  const harness = createWebClient({ responses: [uiSnapshot()], hash: "" });
  await harness.start();
  const start = harness.replacements();

  // A tab is a destination, so it may not overwrite the entry it came from.
  harness.click(tabLink(harness, "llm"));
  assert.equal(harness.replacements() - start, 0);

  // Typing in a search box is in progress, not a destination: it replaces.
  const search = harness.element("search");
  search.value = "acme";
  harness.input(search);
  assert.equal(harness.replacements() - start, 1);
  assert.equal(harness.location.hash, "#/current/llm?scope=tree&q=acme");

  const sort = harness.element("sort");
  sort.value = "name";
  harness.change(sort);
  assert.equal(harness.replacements() - start, 1);
  assert.equal(
    harness.location.hash,
    "#/current/llm?scope=tree&q=acme&sort=name",
  );

  // Clearing the sort empties the table state rather than naming "default".
  const cleared = harness.element("sort");
  cleared.value = "default";
  harness.change(cleared);
  assert.equal(harness.location.hash, "#/current/llm?scope=tree&q=acme");
});

test("a table's search and sort reorder only the rows it already renders", async () => {
  const harness = createWebClient({
    responses: [uiSnapshot()],
    hash: "#/current/llm?scope=tree",
  });
  await harness.start();
  const rows = (): number =>
    harness.element("view").querySelectorAll("tr").length;
  const all = rows();
  assert.equal(all, 2); // the header row plus the one model row the fixture has

  const search = harness.element("search");
  search.value = "zzz";
  harness.input(search);
  assert.equal(rows(), 1);
  assert.equal(harness.texts(harness.element("view")).includes("acme"), false);

  const cleared = harness.element("search");
  cleared.value = "";
  harness.input(cleared);
  assert.equal(rows(), all);
  assert.equal(harness.texts(harness.element("view")).includes("acme"), true);

  // A sort is a per-table setting, and it is route state while its table is active.
  const sort = harness.element("sort");
  assert.equal(sort.querySelectorAll("option").length, 3);
  sort.value = "reverse";
  harness.change(sort);
  assert.equal(harness.location.hash, "#/current/llm?scope=tree&sort=reverse");
});

test("a view's range and table settings are remembered, never linked", async () => {
  const harness = createWebClient({ responses: [uiSnapshot()], hash: "" });
  await harness.start();
  harness.click(control(harness, "range", "days", "7"));
  await settle();

  // The active view's range is route state, so the hash carries it.
  assert.equal(harness.location.hash, "#/current/overview?scope=tree&preset=7");

  // A link to another view carries no range: the entering view decides, and the
  // aggregate starts on its own default.
  harness.click(navLink(harness, "history"));
  assert.equal(harness.location.hash, "#/history/overview");
  harness.click(control(harness, "range", "days", "14"));
  await settle();
  assert.equal(harness.location.hash, "#/history/overview?preset=14");

  // ...and returning to the current view restores that view's remembered range,
  // canonicalized into the address bar so the hash and the render cannot drift.
  harness.click(navLink(harness, "current"));
  await settle();
  assert.equal(harness.location.hash, "#/current/overview?scope=tree&preset=7");

  // A table's own query follows the same rule: the active table's is the route's
  // (so the hash carries it), the inactive one's lives in memory.
  harness.click(tabLink(harness, "llm"));
  assert.equal(harness.location.hash, "#/current/llm?scope=tree&preset=7");
  const search = harness.element("search");
  search.value = "acme";
  harness.input(search);
  assert.equal(harness.element("search").value, "acme");

  harness.click(tabLink(harness, "tools"));
  assert.equal(harness.element("search").value, "");
  harness.click(tabLink(harness, "llm"));
  assert.equal(harness.element("search").value, "acme");
});

test("a table's sort is remembered across a tab switch", async () => {
  const harness = createWebClient({
    responses: [uiSnapshot()],
    hash: "#/current/llm?scope=tree",
  });
  await harness.start();
  const sort = harness.element("sort");
  sort.value = "name";
  harness.change(sort);
  assert.equal(harness.location.hash, "#/current/llm?scope=tree&sort=name");

  // The leaving table's sort is not the next table's; it is remembered for the
  // table it belongs to and restored when that table comes back.
  harness.click(tabLink(harness, "tools"));
  assert.equal(selectedSort(harness), "default");
  harness.click(tabLink(harness, "llm"));
  assert.equal(selectedSort(harness), "name");
  assert.equal(harness.location.hash, "#/current/llm?scope=tree&sort=name");
});

test("focus moves to the section heading on a section change only", async () => {
  const harness = createWebClient({ responses: [uiSnapshot()], hash: "" });
  await harness.start();
  const heading = harness.element("title");
  let focused = 0;
  heading.focus = () => {
    focused += 1;
  };

  harness.click(navLink(harness, "history"));
  await settle();
  assert.equal(focused, 1);
  // A range change re-renders the same section without stealing focus.
  harness.click(control(harness, "range", "days", "14"));
  await settle();
  assert.equal(focused, 1);
  harness.click(navLink(harness, "current"));
  await settle();
  assert.equal(focused, 2);
});

test("a tab that held keyboard focus keeps it across a re-render", async () => {
  const harness = createWebClient({ responses: [uiSnapshot()], hash: "" });
  await harness.start();
  harness.click(tabLink(harness, "llm"));
  const models = tabLink(harness, "llm");
  models.focus();
  assert.equal(harness.activeElement(), models);

  // A range change rebuilds the strip: the focused tab gets its focus back.
  harness.click(control(harness, "range", "days", "14"));
  await settle();
  assert.equal(currentTab(harness), "llm");
  assert.equal(harness.activeElement()?.dataset.tab, "llm");

  // A section change leaves focus to the heading instead.
  harness.click(navLink(harness, "history"));
  await settle();
  assert.equal(harness.activeElement()?.id, "title");
});

test("the search box keeps its focus and caret across its own re-render", async () => {
  const harness = createWebClient({
    responses: [uiSnapshot()],
    hash: "#/current/llm?scope=tree",
  });
  await harness.start();
  const search = harness.element("search");
  search.focus();
  search.value = "ac";
  search.selectionStart = 1;
  harness.input(search);
  // Typing rebuilds the table, so the box is a new node: both the focus and the
  // caret came back to it, at the position the typing left.
  const rebuilt = harness.element("search");
  assert.notEqual(rebuilt, search);
  assert.equal(harness.activeElement(), rebuilt);
  assert.equal(rebuilt.value, "ac");
  assert.equal(rebuilt.selectionStart, 1);

  // A re-render the search box did not ask for leaves focus where it was.
  harness.body().focus();
  const cleared = harness.element("search");
  cleared.value = "";
  harness.input(cleared);
  assert.equal(harness.activeElement(), harness.body());
});

test("an address bar that refuses canonicalization never suppresses the render", async () => {
  const harness = createWebClient({
    responses: [uiSnapshot()],
    replaceStateFails: true,
  });
  await harness.start();
  assert.equal(harness.renders(), 1);
  assert.equal(harness.element("title").textContent, "A session, in focus.");
  assert.deepEqual(visibleTabs(harness), ALL_TABS);
  assert.deepEqual(harness.fetches(), [
    { url: "/api/v1/ui", authorization: "" },
  ]);

  // The address bar reached the applied route through the fallback assignment,
  // and the event the browser sends for it re-parses to the applied key.
  assert.equal(harness.location.hash, "#/current/overview?scope=tree");
  harness.hashchange();
  assert.equal(harness.renders(), 1);

  // Navigation still works: a real hash change is applied and rendered.
  harness.location.hash = "#/history/overview";
  harness.hashchange();
  await settle();
  assert.equal(harness.renders(), 2);
  assert.equal(harness.element("title").textContent, "Pick up the trail.");
});

test("a refused replacement applies the search route through one hash assignment", async () => {
  const harness = createWebClient({
    responses: [uiSnapshot()],
    hash: "#/current/llm?scope=tree",
    replaceStateFails: true,
  });
  await harness.start();
  const renders = harness.renders();
  const before = harness.events.length;
  const search = harness.element("search");
  search.value = "acme";
  harness.input(search);
  // The replacement was refused, so the fallback assignment carried the route
  // once: one history entry, no request, and the render still happened.
  assert.deepEqual(kinds(harness.events.slice(before)), [
    "hashAssign",
    "parse",
  ]);
  assert.deepEqual(harness.events.slice(before, before + 1), [
    { kind: "hashAssign", hash: "#/current/llm?scope=tree&q=acme" },
  ]);
  assert.equal(harness.location.hash, "#/current/llm?scope=tree&q=acme");
  assert.equal(harness.element("search").value, "acme");
  assert.equal(harness.renders(), renders + 1);
  assert.equal(harness.fetches().length, 1);
  // The event the browser sends for that assignment re-parses to the applied
  // key, so it renders nothing a second time.
  harness.hashchange();
  assert.equal(harness.renders(), renders + 1);
  assert.equal(harness.element("search").value, "acme");
});

test("the theme control toggles the DTO's theme in memory only", async () => {
  const harness = createWebClient({ responses: [uiSnapshot()], hash: "" });
  await harness.start();
  const theme = harness.element("theme");
  // The DTO's own theme is the initial one (dark for this fixture).
  assert.equal(harness.body().className.includes("theme-dark"), true);
  assert.equal(theme.textContent, "Light theme");
  harness.click(theme);
  assert.equal(harness.body().className.includes("theme-dark"), false);
  assert.equal(theme.textContent, "Dark theme");
  harness.click(theme);
  assert.equal(harness.body().className.includes("theme-dark"), true);
  // The label names the action, so the control is a plain button: a pressed
  // state beside a label that already flips would contradict it.
  assert.equal(theme.attributes["aria-pressed"], undefined);
});

test("History and Global state the fixed scope once and describe sessions, not one session", async () => {
  const snapshot = uiSnapshot();
  for (const section of ["history", "global"] as const) {
    const harness = createWebClient({
      responses: [snapshot],
      hash: `#/${section}/overview`,
    });
    await harness.start();
    await settle();
    const fixed = harness.element("scope-fixed");
    const sub = harness.element("scope-sub");
    assert.equal(fixed.hidden, false, section);
    assert.equal(sub.hidden, true, section);
    assert.equal(sub.textContent, "", section);
    assert.equal(harness.element("scope-note").textContent, "", section);
    const coverage = snapshot[section].coverage;
    assert.notEqual(coverage, null, section);
    assert.equal(
      harness.element("session-label").textContent,
      coverage?.line,
      section,
    );
  }
});

test("the history table carries an opaque id column with a copy control", async () => {
  const harness = createWebClient({
    responses: [uiSnapshot()],
    hash: "#/history/overview",
  });
  await harness.start();
  await settle();
  const view = harness.element("view");
  // Unavailable sessions are hidden by default (the History view's own
  // predicate), so the reveal control is what makes every row reachable.
  const reveal = view
    .querySelectorAll("button")
    .find((button) => button.dataset.filter === "availableOnly");
  assert.notEqual(reveal, undefined);
  harness.click(reveal as StubElement);
  const headers = view
    .querySelectorAll("th")
    .filter((header) => header.className === "id-cell");
  assert.equal(headers.length, 1);
  const cells = view
    .querySelectorAll("td")
    .filter((cell) => cell.className === "id-cell");
  assert.equal(cells.length, 2); // both fixture sessions, available or not
  for (const cell of cells) {
    assert.equal(typeof cell.attributes["data-full-id"], "string");
    assert.equal((cell.attributes["data-full-id"] ?? "").length > 0, true);
    assert.notEqual(cell.querySelector(".copy-id"), null);
  }
  // Membership is the DTO's own verdict, carried as row state, never re-derived.
  const rows = view
    .querySelectorAll("tr")
    .filter((row) => row.dataset.membership !== undefined);
  assert.deepEqual(
    rows.map((row) => row.dataset.membership),
    ["member", "unknown"],
  );
  // The session with no replayable detail publishes no figure at all.
  const unavailable = cells.find(
    (cell) => cell.attributes["data-full-id"] === "session-b",
  );
  const values = harness
    .texts(unavailable?.parentNode as StubElement)
    .join(" ");
  assert.equal(values.includes("Unavailable"), true);
  assert.equal(/\b0\b/.test(values), false);
});

// ---------------------------------------------------------------------------
// client.js: the presentation the legacy document rendered
// ---------------------------------------------------------------------------

test("the overview renders the DTO's compaction count and cache reuse", async () => {
  const harness = createWebClient({ responses: [uiSnapshot()], hash: "" });
  await harness.start();
  const cards = metrics(harness);
  assert.equal(
    cards.some((card) => card.includes("Compactions") && card.includes("1")),
    true,
  );
  assert.equal(
    cards.some((card) => card.includes("Cache reuse") && card.includes("6.1%")),
    true,
  );
});

test("the overview renders native economics from the selected range", async () => {
  const snapshot = uiSnapshot();
  const range = snapshot.current.tree.range;
  if (range === undefined) throw new Error("fixture must carry a range");
  range.usageEconomics = {
    input: {
      tokens: 10,
      cost: 0.01,
      tokenCoverage: "complete",
      costCoverage: "complete",
    },
    output: {
      tokens: 5,
      cost: 0.02,
      tokenCoverage: "partial",
      costCoverage: "partial",
    },
    cacheRead: {
      tokens: 0,
      cost: 0,
      tokenCoverage: "complete",
      costCoverage: "complete",
    },
    cacheWrite: {
      tokenCoverage: "unavailable",
      costCoverage: "unavailable",
    },
    reasoning: { tokens: 0, coverage: "complete" },
    cacheReuse: { percent: 0, denominatorTokens: 10, coverage: "partial" },
  };
  const harness = createWebClient({ responses: [snapshot], hash: "" });
  await harness.start();
  const renderedMetrics = metrics(harness);
  const total = renderedMetrics.find((card) => card.includes("Total tokens"));
  const cache = renderedMetrics.find((card) => card.startsWith("Cache "));
  assert.ok(total);
  assert.ok(cache);
  assert.equal(total.includes("Input tokens") && total.includes("10"), true);
  assert.equal(
    total.includes("Output tokens") && total.includes("5 · partial"),
    true,
  );
  assert.equal(total.includes("Cache read tokens"), false);
  assert.equal(total.includes("Cache denominator"), false);
  assert.equal(
    cache.includes("Cache read tokens") && cache.includes("0"),
    true,
  );
  assert.equal(
    cache.includes("Cache write tokens") && cache.includes("Unavailable"),
    true,
  );
  assert.equal(cache.includes("Cache reuse") && cache.includes("0.0%"), true);
  assert.equal(
    cache.includes("Cache denominator") && cache.includes("10 · partial"),
    true,
  );
  assert.equal(
    harness
      .element("view")
      .querySelectorAll(".section-gap")
      .some((card) =>
        harness.texts(card).join(" ").includes("Usage composition"),
      ),
    true,
  );
});

test("the overview renders Cache reuse as Unavailable without a denominator", async () => {
  const snapshot = uiSnapshot();
  const range = snapshot.current.tree.range;
  if (range?.usageEconomics === undefined) {
    throw new Error("fixture must carry range economics");
  }
  range.usageEconomics = {
    ...range.usageEconomics,
    cacheReuse: { coverage: "unavailable" },
  };
  const harness = createWebClient({ responses: [snapshot], hash: "" });
  await harness.start();
  assert.equal(
    metrics(harness).some(
      (card) => card.includes("Cache reuse") && card.includes("Unavailable"),
    ),
    true,
  );
});

test("the overview compacts the breakdown and keeps the total precise", async () => {
  const snapshot = uiSnapshot();
  const view = snapshot.current.tree;
  const report = view.report;
  if (report?.usage === undefined || view.range === undefined) {
    throw new Error("fixture must carry a tree usage and range");
  }
  report.usage = {
    ...report.usage,
    inputTokens: 1_000,
    outputTokens: 1_250,
    cacheReadTokens: 1_000_000,
    cacheWriteTokens: 1_500_000,
  };
  view.range.totals = { ...view.range.totals, totalTokens: 1_234_567 };
  view.range.usageEconomics = undefined;

  const harness = createWebClient({ responses: [snapshot], hash: "" });
  await harness.start();
  const renderedMetrics = metrics(harness);
  const total = renderedMetrics.find((card) => card.includes("Total tokens"));
  const cache = renderedMetrics.find((card) => card.startsWith("Cache "));
  assert.ok(total);
  assert.ok(cache);
  assert.equal(total.includes("Input") && total.includes("1K"), true);
  assert.equal(total.includes("Output") && total.includes("1.3K"), true);
  assert.equal(total.includes("Cache read"), false);
  assert.equal(total.includes("Cache write"), false);
  assert.equal(cache.includes("Cache read") && cache.includes("1M"), true);
  assert.equal(cache.includes("Cache write") && cache.includes("1.5M"), true);
  assert.equal(total.includes("1,234,567"), true);
  assert.equal(total.includes("1.2M"), false);
});

test("every session tab renders from the DTO's own published rows", async () => {
  const harness = createWebClient({
    responses: [uiSnapshot()],
    hash: "#/current/overview?scope=tree",
  });
  await harness.start();
  for (const tab of ALL_TABS) {
    harness.click(tabLink(harness, tab));
    assert.equal(currentTab(harness), tab, tab);
    assert.equal(harness.element("view").children.length > 0, true, tab);
    assert.match(
      harness.element("announcement").textContent,
      /^Current session, /,
      tab,
    );
  }
  const rendered = (): string =>
    harness.texts(harness.element("view")).join(" ");
  // The one LLM tab renders both halves of the same scope: the model table
  // first, then the child-run breakdown. The fixture publishes no child runs,
  // so the second half states that published emptiness instead of inventing a
  // zero or a row.
  harness.click(tabLink(harness, "llm"));
  assert.equal(rendered().includes("acme"), true);
  assert.equal(
    rendered().includes("No observations in the selected scope."),
    true,
  );
  harness.click(tabLink(harness, "tools"));
  assert.equal(rendered().includes("bash"), true);
  harness.click(tabLink(harness, "errors"));
  assert.equal(rendered().includes("generation-error"), true);
  harness.click(tabLink(harness, "ledger"));
  assert.equal(harness.element("view").querySelectorAll("tr").length > 1, true);
  harness.click(tabLink(harness, "environment"));
  assert.equal(rendered().includes("Description"), true);
  harness.click(tabLink(harness, "integrations"));
  assert.equal(rendered().includes("context"), true);
  // The evidence tab is always present and carries the DTO's own rows.
  harness.click(tabLink(harness, "overview"));
  assert.equal(rendered().includes("Evidence, not estimates."), true);
});

test("a tool route filters the calls list and clear restores it", async () => {
  const harness = createWebClient({
    responses: [uiSnapshot()],
    hash: "#/current/tools?scope=tree",
  });
  await harness.start();
  const view = (): StubElement => harness.element("view");
  // The summary table comes first, the calls timeline second.
  const calls = (): StubElement =>
    view().querySelectorAll("table")[1] as StubElement;
  const rows = (): number => calls().querySelectorAll("tr").length;
  assert.equal(rows(), 3); // the header row plus the fixture's two calls

  const filter = view()
    .querySelectorAll("a")
    .find((anchor) => anchor.dataset.entity === "tool:read");
  assert.notEqual(filter, undefined);
  // The tool link names the route that filters calls and focuses its summary row.
  assert.equal(
    (filter as StubElement).attributes.href,
    "#/current/tools?scope=tree&entity=tool%3Aread",
  );
  harness.click(filter as StubElement);
  assert.equal(rows(), 2);
  assert.equal(
    harness.location.hash,
    "#/current/tools?scope=tree&entity=tool%3Aread",
  );

  const clear = view()
    .querySelectorAll("button")
    .find((button) => button.dataset.clearFilter !== undefined);
  assert.notEqual(clear, undefined);
  harness.click(clear as StubElement);
  assert.equal(rows(), 3);
});

test("a tool link routes to Tools, filters calls, and focuses its row", async () => {
  const harness = createWebClient({
    responses: [uiSnapshot()],
    hash: "#/current/tools?scope=tree",
  });
  await harness.start();
  const link = harness
    .element("view")
    .querySelectorAll("a")
    .find((anchor) => anchor.dataset.entity === "tool:read");
  assert.notEqual(link, undefined);
  const row = link as StubElement;
  assert.equal(
    row.attributes.href,
    "#/current/tools?scope=tree&entity=tool%3Aread",
  );
  harness.click(row);
  const calls = harness.element("view").querySelectorAll("table")[1];
  assert.notEqual(calls, undefined);
  assert.equal(calls?.querySelectorAll("tr").length, 2);
  assert.equal(
    calls?.querySelectorAll("tr")[1]?.querySelectorAll("td").length,
    6,
  );
  const summary = harness.element("view").querySelectorAll("table")[0];
  assert.equal(
    summary?.querySelectorAll("tr")[1]?.querySelectorAll("td").length,
    11,
  );
  assert.equal(harness.location.hash, row.attributes.href);
  assert.equal(harness.activeElement()?.dataset.entity, "tool:read");
});

test("a skill link routes to Skills and focuses its row", async () => {
  const harness = createWebClient({
    responses: [uiSnapshot()],
    hash: "#/current/skills?scope=tree",
  });
  await harness.start();
  const link = harness
    .element("view")
    .querySelectorAll("a")
    .find((anchor) => anchor.dataset.entity === "skill:build");
  assert.notEqual(link, undefined);
  const row = link as StubElement;
  assert.equal(
    row.attributes.href,
    "#/current/skills?scope=tree&entity=skill%3Abuild",
  );
  harness.click(row);
  assert.equal(harness.location.hash, row.attributes.href);
  assert.equal(harness.activeElement()?.dataset.entity, "skill:build");
});

test("a row link is a real route that keeps the context and focuses its row", async () => {
  const harness = createWebClient({
    responses: [uiSnapshot()],
    hash: "#/current/llm?scope=tree&preset=7",
  });
  await harness.start();
  const link = harness
    .element("view")
    .querySelectorAll("a")
    .find((anchor) => anchor.dataset.entity === "model:acme/alpha");
  assert.notEqual(link, undefined);
  const row = link as StubElement;
  // The destination keeps the active scope and range and names the row's id.
  assert.equal(
    row.attributes.href,
    "#/current/llm?scope=tree&preset=7&entity=model%3Aacme%2Falpha",
  );
  const view = harness.element("view");
  const querySelectorAll = view.querySelectorAll.bind(view);
  view.querySelectorAll = (selector) => {
    const result = querySelectorAll(selector);
    if (selector === ".entity") {
      // NodeList has no Array.prototype.filter method.
      Object.defineProperty(result, "filter", { value: undefined });
    }
    return result;
  };
  harness.click(row);
  assert.equal(harness.location.hash, row.attributes.href);
  // No new request: the destination renders the projection already in hand.
  assert.equal(harness.fetches().length, 1);
  assert.equal(harness.activeElement()?.dataset.entity, "model:acme/alpha");
  assert.equal(
    harness.activeElement()?.className.includes("entity-focus"),
    true,
  );
});

test("an in-range parent link navigates, and back and forward restore its focus", async () => {
  const snapshot = uiSnapshot();
  const range = snapshot.current.tree.range;
  if (range === undefined) throw new Error("fixture must carry a tree range");
  const parentId = `subagent-${"b".repeat(64)}`;
  const childId = `subagent-${"c".repeat(64)}`;
  const agentRow = (input: {
    id: string;
    parentId: string | null;
    agent: string;
    parent: UiAgentParent;
  }): UiAgentRow => ({
    id: input.id,
    parentId: input.parentId,
    agent: input.agent,
    status: "succeeded",
    confidence: "native",
    artifacts: null,
    observedAt: null,
    evidenceToolId: null,
    model: null,
    thinking: null,
    failure: null,
    usage: null,
    durationMs: null,
    durationLabel: null,
    generations: null,
    toolCalls: null,
    errorCount: null,
    effortCoverage: {
      duration: "unavailable",
      generations: "unavailable",
      tools: "unavailable",
      errors: "unavailable",
      usage: "unavailable",
      cost: "unavailable",
    },
    parent: input.parent,
  });
  range.agents = [
    agentRow({
      id: parentId,
      parentId: null,
      agent: "orchestrator",
      parent: "none",
    }),
    agentRow({ id: childId, parentId, agent: "worker", parent: "in-range" }),
  ];
  range.childUsage = {
    runsTotal: 2,
    runsWithUsage: 0,
    totalTokens: null,
    cost: null,
    failedCost: null,
    failedRunsWithUsage: 0,
    byStatus: {
      succeeded: 2,
      failed: 0,
      interrupted: 0,
      running: 0,
      unknown: 0,
    },
  };

  const harness = createWebClient({
    responses: [snapshot],
    // The parent column is the table's own presentation of the relation; the
    // tree expresses the same in-range verdict by nesting the row instead.
    hash: "#/current/llm?scope=tree&view=table",
  });
  await harness.start();
  const link = harness
    .element("view")
    .querySelectorAll("a")
    .find((anchor) => anchor.dataset.entity === `agent:${parentId}`);
  assert.notEqual(link, undefined);
  const parentLink = link as StubElement;
  assert.equal(parentLink.textContent, "orchestrator");
  assert.equal(
    parentLink.attributes.href,
    `#/current/llm?scope=tree&view=table&entity=agent%3A${parentId}`,
  );

  // Following it stays in the same view and focuses the parent's own row.
  harness.click(parentLink);
  assert.equal(harness.location.hash, parentLink.attributes.href);
  assert.equal(harness.fetches().length, 1);
  assert.equal(harness.activeElement()?.dataset.entity, `agent:${parentId}`);
  assert.equal(
    harness.activeElement()?.className.includes("entity-focus"),
    true,
  );

  // Back: the entity leaves the route, so the focus effect is not applied and
  // the replaced subtree leaves nothing pinned or filtered.
  harness.location.hash = "#/current/llm?scope=tree&view=table";
  harness.popstate();
  assert.equal(
    harness.element("view").querySelectorAll(".entity-focus").length,
    0,
  );
  assert.equal(harness.activeElement()?.dataset.entity, undefined);
  assert.equal(harness.fetches().length, 1);

  // Forward: the same route focuses the same row again.
  harness.location.hash = parentLink.attributes.href;
  harness.hashchange();
  assert.equal(harness.activeElement()?.dataset.entity, `agent:${parentId}`);
  assert.equal(
    harness.element("view").querySelectorAll(".entity-focus").length,
    1,
  );
});

test("a known parent with no materialized row never renders as Unavailable", async () => {
  const snapshot = uiSnapshot();
  const range = snapshot.current.tree.range;
  if (range === undefined) throw new Error("fixture must carry a tree range");
  const containerId = `subagent-${"b".repeat(64)}`;
  const childId = `subagent-${"c".repeat(64)}`;
  const rootlessId = `subagent-${"d".repeat(64)}`;
  const malformedId = `subagent-${"e".repeat(64)}`;
  const agentRow = (input: {
    id: string;
    parentId: string | null;
    agent: string;
    parent: UiAgentParent;
  }): UiAgentRow => ({
    id: input.id,
    parentId: input.parentId,
    agent: input.agent,
    status: "succeeded",
    confidence: "native",
    artifacts: null,
    observedAt: null,
    evidenceToolId: null,
    model: null,
    thinking: null,
    failure: null,
    usage: null,
    durationMs: null,
    durationLabel: null,
    generations: null,
    toolCalls: null,
    errorCount: null,
    effortCoverage: {
      duration: "unavailable",
      generations: "unavailable",
      tools: "unavailable",
      errors: "unavailable",
      usage: "unavailable",
      cost: "unavailable",
    },
    parent: input.parent,
  });
  range.agents = [
    agentRow({
      id: childId,
      parentId: containerId,
      agent: "worker",
      parent: "orchestration-run",
    }),
    agentRow({
      id: rootlessId,
      parentId: null,
      agent: "rootless",
      parent: "none",
    }),
    agentRow({
      id: malformedId,
      parentId: "not-an-opaque-id",
      agent: "malformed",
      parent: "unknown",
    }),
  ];
  range.childUsage = {
    runsTotal: 3,
    runsWithUsage: 0,
    totalTokens: null,
    cost: null,
    failedCost: null,
    failedRunsWithUsage: 0,
    byStatus: {
      succeeded: 3,
      failed: 0,
      interrupted: 0,
      running: 0,
      unknown: 0,
    },
  };

  const harness = createWebClient({
    responses: [snapshot],
    hash: "#/current/llm?scope=tree&view=table",
  });
  await harness.start();
  const view = harness.element("view");
  const parentCell = (id: string): StubElement => {
    const mark = view
      .querySelectorAll("span")
      .find((element) => element.dataset.entity === `agent:${id}`);
    const row = mark?.closest("tr") ?? null;
    if (row === null) throw new Error(`no row for ${id}`);
    const cell = row.children[row.children.length - 1];
    if (cell === undefined) throw new Error(`no parent cell for ${id}`);
    return cell;
  };
  // The known-but-unmaterialized parent states the run container, never the
  // Unavailable wording and never a link to a row that does not exist.
  assert.equal(parentCell(childId).textContent, "Parent: orchestration run");
  assert.equal(parentCell(rootlessId).textContent, "Parent: none");
  assert.equal(parentCell(malformedId).textContent, "Parent: Unavailable");
  assert.equal(
    view
      .querySelectorAll("a")
      .some((anchor) => anchor.dataset.entity === `agent:${containerId}`),
    false,
  );
});

test("ErrorRow references are entity links wherever the DTO publishes an id", async () => {
  const snapshot = uiSnapshot();
  const range = snapshot.current.tree.range;
  if (range === undefined) throw new Error("fixture must carry a tree range");
  // Two runs of the same session: an in-range parent and its child. L2 decides
  // the parent verdicts; the fixture rows carry them already.
  range.agents = [
    {
      id: "parent-run",
      parentId: null,
      agent: "orchestrator",
      status: "succeeded",
      confidence: "native",
      artifacts: null,
      observedAt: null,
      evidenceToolId: null,
      model: null,
      thinking: null,
      failure: null,
      usage: null,
      durationMs: null,
      durationLabel: null,
      generations: null,
      toolCalls: null,
      errorCount: null,
      effortCoverage: {
        duration: "unavailable",
        generations: "unavailable",
        tools: "unavailable",
        errors: "unavailable",
        usage: "unavailable",
        cost: "unavailable",
      },
      parent: "none",
    },
    {
      id: "child-run",
      parentId: "parent-run",
      agent: "worker",
      status: "failed",
      confidence: "native",
      artifacts: null,
      observedAt: null,
      evidenceToolId: null,
      model: null,
      thinking: null,
      failure: null,
      usage: null,
      durationMs: null,
      durationLabel: null,
      generations: null,
      toolCalls: null,
      errorCount: null,
      effortCoverage: {
        duration: "unavailable",
        generations: "unavailable",
        tools: "unavailable",
        errors: "unavailable",
        usage: "unavailable",
        cost: "unavailable",
      },
      parent: "in-range",
    },
  ];
  range.childUsage = {
    runsTotal: 2,
    runsWithUsage: 0,
    totalTokens: null,
    cost: null,
    failedCost: null,
    failedRunsWithUsage: 0,
    byStatus: {
      succeeded: 1,
      failed: 1,
      interrupted: 0,
      running: 0,
      unknown: 0,
    },
  };
  const error = range.errors[0];
  if (error === undefined) throw new Error("fixture must carry an error row");
  range.errors = [
    {
      ...error,
      toolName: "read",
      toolSource: "builtin",
      toolStatus: "succeeded",
      relatedChildIds: ["child-run", "missing-run"],
    },
  ];

  const errors = createWebClient({
    responses: [snapshot],
    hash: "#/current/errors?scope=tree",
  });
  await errors.start();
  const view = errors.element("view");
  const tool = view
    .querySelectorAll("a")
    .find((link) => link.dataset.entity === "tool:read");
  assert.notEqual(tool, undefined);
  assert.equal(
    (tool as StubElement).attributes.href,
    "#/current/tools?scope=tree&entity=tool%3Aread",
  );
  assert.equal((tool as StubElement).textContent, "read · builtin");

  const child = view
    .querySelectorAll("a")
    .find((link) => link.dataset.entity === "agent:child-run");
  assert.notEqual(child, undefined);
  assert.equal((child as StubElement).textContent, "worker");
  assert.equal(
    (child as StubElement).attributes.href,
    "#/current/llm?scope=tree&entity=agent%3Achild-run",
  );
  // A candidate the payload does not carry is the catalog's Unavailable wording,
  // never the raw run id.
  const texts = errors.texts(view).join(" ");
  assert.equal(texts.includes("missing-run"), false);
  assert.equal(texts.includes("Unavailable"), true);

  // The Agent row whose parent L2 calls in-range links to the parent's own row,
  // and following it focuses that row.
  const agents = createWebClient({
    responses: [snapshot],
    hash: "#/current/llm?scope=tree&view=table",
  });
  await agents.start();
  const parent = agents
    .element("view")
    .querySelectorAll("a")
    .find((link) => link.dataset.entity === "agent:parent-run");
  assert.notEqual(parent, undefined);
  assert.equal((parent as StubElement).textContent, "orchestrator");
  agents.click(parent as StubElement);
  assert.equal(agents.activeElement()?.dataset.entity, "agent:parent-run");
});

test("the history aggregate renders coverage, membership, and its own rows", async () => {
  const harness = createWebClient({
    responses: [uiSnapshot()],
    hash: "#/history/overview",
  });
  await harness.start();
  await settle();
  // The membership claims below include the session the view hides by default,
  // so reveal it through the view's own control first.
  const reveal = harness
    .element("view")
    .querySelectorAll("button")
    .find((button) => button.dataset.filter === "availableOnly");
  assert.notEqual(reveal, undefined);
  harness.click(reveal as StubElement);
  const texts = harness.texts(harness.element("view")).join(" ");
  assert.equal(texts.includes("Coverage"), true);
  assert.equal(harness.element("title").textContent, "Pick up the trail.");
  assert.equal(texts.includes("session-a"), true);
  // The member row publishes its own membership and its own usage figures; the
  // session with nothing published states Unavailable instead of a zero.
  const view = harness.element("view");
  const rows = view
    .querySelectorAll("tr")
    .filter((row) => row.dataset.membership !== undefined);
  const member = rows.find((row) => row.dataset.membership === "member");
  const unknown = rows.find((row) => row.dataset.membership === "unknown");
  assert.notEqual(member, undefined);
  assert.notEqual(unknown, undefined);
  const memberText = harness.texts(member as StubElement).join(" ");
  assert.equal(memberText.includes("1,200"), true);
  assert.equal(memberText.includes("$0.24"), true);
  const unknownText = harness.texts(unknown as StubElement).join(" ");
  assert.equal(unknownText.includes("Unavailable"), true);
  assert.equal(/\b0\b|\$0\.00/.test(unknownText), false);
});

test("the history range hides known out-of-range sessions but keeps unknown rows revealable", async () => {
  const base = uiSnapshot();
  const member = base.history.sessions.find(
    (session) => session.membership === "member",
  );
  if (member === undefined) throw new Error("fixture must publish a member");
  const snapshot = {
    ...base,
    history: {
      ...base.history,
      sessions: [
        ...base.history.sessions,
        { ...member, sessionId: "session-out", membership: "out" as const },
      ],
    },
  };
  const harness = createWebClient({
    responses: [snapshot],
    hash: "#/history/overview",
  });
  await harness.start();
  await settle();
  const memberships = () =>
    harness
      .element("view")
      .querySelectorAll("tr")
      .filter((row) => row.dataset.membership !== undefined)
      .map((row) => row.dataset.membership);
  assert.deepEqual(memberships(), ["member"]);

  const availableOnly = harness
    .element("view")
    .querySelectorAll("button")
    .find((button) => button.dataset.filter === "availableOnly");
  assert.notEqual(availableOnly, undefined);
  harness.click(availableOnly as StubElement);
  assert.deepEqual(memberships(), ["member", "unknown"]);
});

test("the global aggregate renders the DTO's own totals and inventory", async () => {
  const harness = createWebClient({
    responses: [uiSnapshot()],
    hash: "#/global/overview",
  });
  await harness.start();
  const texts = harness.texts(harness.element("view")).join(" ");
  assert.equal(texts.includes("Coverage"), true);
  assert.equal(texts.includes("Observed days"), true);
  assert.equal(texts.includes("Commands"), true);
  assert.equal(harness.element("tabs").querySelectorAll("a").length, 1);
});

// ---------------------------------------------------------------------------
// client.js: the chart and the table read the section's own daily rows
// ---------------------------------------------------------------------------

/** The chart's metric toggles, in vocabulary order. */
function metricToggles(harness: Harness): StubElement[] {
  return harness.element("view").querySelectorAll("button.metric-toggle");
}

/** Every metric the picker offers, in vocabulary order. */
function offeredMetrics(harness: Harness): (string | undefined)[] {
  return metricToggles(harness).map((toggle) => toggle.dataset.metric);
}

/** The pressed metrics, in vocabulary order. */
function pressedMetrics(harness: Harness): (string | undefined)[] {
  return metricToggles(harness)
    .filter((toggle) => toggle.getAttribute("aria-pressed") === "true")
    .map((toggle) => toggle.dataset.metric);
}

/** One toggle, by the metric it selects. */
function metricToggle(harness: Harness, name: string): StubElement {
  const toggle = metricToggles(harness).find(
    (node) => node.dataset.metric === name,
  );
  if (toggle === undefined) throw new Error(`no chart metric toggle: ${name}`);
  return toggle;
}

/** The chart the client last projected: its labels, series, axes, and gaps. */
function lastChart(harness: Harness) {
  const input = harness.chartInputs().at(-1);
  if (input === undefined) throw new Error("the client projected no chart");
  return input;
}

/** The chart data table's headers, in render order. */
function chartDataHeaders(harness: Harness): (string | undefined)[] {
  const details = harness.element("view").querySelectorAll("details")[0];
  if (details === undefined) throw new Error("no chart data table");
  return details.querySelectorAll("th").map((header) => header.textContent);
}

/** One data row of the chart's exact-value table, as its cells read. */
function chartDataRow(harness: Harness, index: number) {
  const details = harness.element("view").querySelectorAll("details")[0];
  if (details === undefined) throw new Error("no chart data table");
  return details
    .querySelectorAll("tr")
    [index]?.querySelectorAll("td")
    .map((cell) => cell.textContent);
}

test("the browser chart vocabulary includes native token buckets", () => {
  const source = readFileSync(
    new URL("../../scripts/web/client.js", import.meta.url),
    "utf8",
  );
  assert.match(
    source,
    /const CHART_METRICS = \["sessions", "cost", "tokens", "generations", "tools", "inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens"\]/,
  );
  assert.match(source, /row\[name\]/);
});

test("the global chart offers only the metrics its daily rows publish", async () => {
  const harness = createWebClient({
    responses: [uiSnapshot()],
    hash: "#/global/overview",
  });
  await harness.start();
  assert.deepEqual(plain(offeredMetrics(harness)), [
    "sessions",
    "cost",
    "tokens",
    "inputTokens",
    "outputTokens",
    "cacheReadTokens",
    "cacheWriteTokens",
  ]);
  assert.deepEqual(
    plain(metricToggles(harness).map((toggle) => toggle.textContent)),
    [
      "Sessions",
      "Cost",
      "Tokens",
      "Input tokens",
      "Output tokens",
      "Cache read tokens",
      "Cache write tokens",
    ],
  );
  // The default is the pair whose units differ, so the axis rule is what the
  // reader sees before choosing anything.
  assert.deepEqual(plain(pressedMetrics(harness)), ["cost", "tokens"]);
  // One column per published field: a global daily row carries no generation or
  // tool count, so the table has no cell to fill with a fabricated zero.
  assert.deepEqual(chartDataHeaders(harness), [
    "Date",
    "Sessions",
    "Tokens",
    "Cost (USD)",
  ]);
  assert.deepEqual(chartDataRow(harness, 1), [
    "2026-02-01",
    "1",
    "400",
    "$0.08",
  ]);
  const rendered = harness.texts(harness.element("view")).join(" ");
  assert.equal(rendered.includes("NaN"), false);
  assert.equal(rendered.includes("undefined"), false);
});

test("a session view offers every metric its own daily rows publish", async () => {
  const harness = createWebClient({
    responses: [uiSnapshot()],
    hash: "#/current/overview?scope=tree",
  });
  await harness.start();
  assert.deepEqual(plain(offeredMetrics(harness)), [
    "sessions",
    "cost",
    "tokens",
    "generations",
    "tools",
    "inputTokens",
    "outputTokens",
    "cacheReadTokens",
    "cacheWriteTokens",
  ]);
  assert.deepEqual(chartDataHeaders(harness), [
    "Date",
    "Sessions",
    "Tokens",
    "Cost (USD)",
    "Generations",
    "Tool calls",
  ]);
});

test("native daily metrics read published fields and preserve gaps", async () => {
  const snapshot = uiSnapshot();
  const rows = snapshot.current.tree.range?.daily ?? [];
  if (rows.length < 2) throw new Error("fixture must carry two session days");
  (rows[0] as { inputTokens?: number }).inputTokens = 321;
  delete (rows[1] as { inputTokens?: number }).inputTokens;
  const harness = createWebClient({
    responses: [snapshot],
    hash: "#/current/overview?scope=tree",
  });
  await harness.start();
  harness.click(metricToggle(harness, "inputTokens"));
  assert.deepEqual(
    plain(
      lastChart(harness).series.find((series) => series.key === "inputTokens")
        ?.values,
    ),
    [321, null],
  );
  assert.deepEqual(chartDataHeaders(harness), [
    "Date",
    "Sessions",
    "Tokens",
    "Cost (USD)",
    "Generations",
    "Tool calls",
    "Input tokens",
  ]);
  assert.deepEqual(chartDataRow(harness, 2), [
    "2026-02-02",
    "1",
    "800",
    "$0.16",
    "1",
    "1",
    "Unavailable",
  ]);
});

test("a second metric adds a series, and only cost changes axis", async () => {
  const harness = createWebClient({
    responses: [uiSnapshot()],
    hash: "#/current/overview?scope=tree",
  });
  await harness.start();
  const pair = lastChart(harness);
  assert.deepEqual(plain(pair.series.map((series) => series.key)), [
    "cost",
    "tokens",
  ]);
  // Money and counts do not share a scale: cost takes the right axis, counts the
  // left one, and each series keeps its own value formatter.
  assert.deepEqual(plain(pair.series.map((series) => series.axis)), [
    "y1",
    "y",
  ]);
  assert.deepEqual(plain(pair.series.map((series) => series.format)), [
    "cost",
    "number",
  ]);
  assert.deepEqual(plain(pair.series.map((series) => series.values)), [
    [0.08, 0.16],
    [400, 800],
  ]);
  assert.deepEqual(plain(pair.labels), ["2026-02-01", "2026-02-02"]);
  assert.match(pair.ariaLabel, /Cost, Tokens/);

  harness.click(metricToggle(harness, "tools"));
  const three = lastChart(harness);
  // The added metric joins in vocabulary order, the order the picker states.
  assert.deepEqual(plain(three.series.map((series) => series.key)), [
    "cost",
    "tokens",
    "tools",
  ]);
  assert.deepEqual(plain(three.series.map((series) => series.axis)), [
    "y1",
    "y",
    "y",
  ]);
  assert.deepEqual(plain(pressedMetrics(harness)), ["cost", "tokens", "tools"]);
});

test("a lone metric draws on the left axis and states no axis rule", async () => {
  const harness = createWebClient({
    responses: [uiSnapshot()],
    hash: "#/current/overview?scope=tree",
  });
  await harness.start();
  harness.click(metricToggle(harness, "tokens"));
  const lone = lastChart(harness);
  assert.deepEqual(plain(lone.series.map((series) => series.key)), ["cost"]);
  assert.deepEqual(plain(lone.series.map((series) => series.axis)), ["y"]);
  assert.deepEqual(plain(pressedMetrics(harness)), ["cost"]);
  assert.equal(
    harness.texts(harness.element("view")).join(" ").includes("right axis"),
    false,
  );
});

test("the last pressed metric cannot be turned off", async () => {
  const harness = createWebClient({
    responses: [uiSnapshot()],
    hash: "#/current/overview?scope=tree",
  });
  await harness.start();
  harness.click(metricToggle(harness, "tokens"));
  assert.deepEqual(plain(pressedMetrics(harness)), ["cost"]);
  // A chart of nothing is not a state this view offers: the last toggle stays on.
  harness.click(metricToggle(harness, "cost"));
  assert.deepEqual(plain(pressedMetrics(harness)), ["cost"]);
  assert.deepEqual(
    plain(lastChart(harness).series.map((series) => series.key)),
    ["cost"],
  );
});

test("the metric selection survives a tab switch inside the session", async () => {
  const harness = createWebClient({
    responses: [uiSnapshot()],
    hash: "#/current/overview?scope=tree",
  });
  await harness.start();
  harness.click(metricToggle(harness, "tools"));
  assert.deepEqual(plain(pressedMetrics(harness)), ["cost", "tokens", "tools"]);
  harness.click(tabLink(harness, "llm"));
  harness.click(tabLink(harness, "overview"));
  assert.deepEqual(plain(pressedMetrics(harness)), ["cost", "tokens", "tools"]);
  assert.deepEqual(
    plain(lastChart(harness).series.map((series) => series.key)),
    ["cost", "tokens", "tools"],
  );
});

test("a day that does not publish a metric is a gap, never a zero", async () => {
  const snapshot = uiSnapshot();
  const day = snapshot.global.daily[0];
  if (day === undefined) throw new Error("fixture must carry global days");
  delete (day as { cost?: number }).cost;
  const harness = createWebClient({
    responses: [snapshot],
    hash: "#/global/overview",
  });
  await harness.start();
  const input = lastChart(harness);
  const cost = input.series.find((series) => series.key === "cost");
  // The gap is a `null` point, and the metric that does carry a value still
  // draws its own.
  assert.deepEqual(plain(cost?.values), [null, 0.16]);
  assert.deepEqual(
    plain(input.series.find((series) => series.key === "tokens")?.values),
    [400, 800],
  );
  // Nor does the table invent a figure for the value the row never held: no
  // `$0.00` for a cost, and no bound such as `< $0.0001` either.
  assert.deepEqual(chartDataRow(harness, 1), [
    "2026-02-01",
    "1",
    "400",
    "Unavailable",
  ]);
  const rendered = harness.texts(harness.element("view")).join(" ");
  assert.equal(rendered.includes("NaN"), false);
  assert.equal(rendered.includes("$0.00"), false);
});

test("a selected metric the rows cannot fill is stated, not dropped", async () => {
  const snapshot = uiSnapshot();
  const rows = snapshot.current.tree.range?.daily ?? [];
  if (rows.length === 0) throw new Error("fixture must carry session days");
  rows.forEach((row) => {
    delete (row as { generations?: number }).generations;
  });
  const harness = createWebClient({
    responses: [snapshot],
    hash: "#/current/overview?scope=tree",
  });
  await harness.start();
  harness.click(metricToggle(harness, "generations"));
  // The toggle stays pressed and the metric is named, so the reader can tell an
  // empty metric from one that was never selected.
  assert.deepEqual(plain(pressedMetrics(harness)), [
    "cost",
    "tokens",
    "generations",
  ]);
  assert.deepEqual(
    plain(lastChart(harness).series.map((series) => series.key)),
    ["cost", "tokens"],
  );
  assert.match(
    harness.texts(harness.element("view")).join(" "),
    /Unavailable in this range: Generations/,
  );
});

test("a chart whose every selected metric is unavailable draws nothing", async () => {
  const snapshot = uiSnapshot();
  snapshot.global.daily.forEach((day) => {
    delete (day as { cost?: number }).cost;
    delete (day as { totalTokens?: number }).totalTokens;
  });
  const harness = createWebClient({
    responses: [snapshot],
    hash: "#/global/overview",
  });
  await harness.start();
  const view = harness.element("view");
  // Nothing is plotted and no cell is written for a value the rows never had.
  assert.equal(harness.chartInputs().length, 0);
  assert.equal(view.querySelectorAll("details").length, 0);
  assert.equal(harness.texts(view).join(" ").includes("NaN"), false);
});

// ---------------------------------------------------------------------------
// client.js: the four copy lookups the renderer performs
// ---------------------------------------------------------------------------

test("the renderer's words are catalog words, including at its four lookups", async () => {
  // The history Status column: L2's status verdict key is a catalog key.
  const history = createWebClient({
    responses: [uiSnapshot()],
    hash: "#/history/overview",
  });
  await history.start();
  await settle();
  const member = history
    .element("view")
    .querySelectorAll("tr")
    .find((row) => row.dataset.membership === "member");
  assert.notEqual(member, undefined);
  assert.equal(
    history
      .texts(member as StubElement)
      .join(" ")
      .includes("No error records"),
    true,
  );

  // The Ledger's ID column header.
  const ledger = createWebClient({
    responses: [uiSnapshot()],
    hash: "#/current/ledger?scope=tree",
  });
  await ledger.start();
  assert.equal(
    ledger
      .element("view")
      .querySelectorAll("th")
      .some((header) => header.textContent === "ID"),
    true,
  );

  // The Global aggregate's tracked-sessions card.
  const global = createWebClient({
    responses: [uiSnapshot()],
    hash: "#/global/overview",
  });
  await global.start();
  assert.equal(
    global
      .element("view")
      .querySelectorAll(".metric")
      .some((card) =>
        global.texts(card).join(" ").includes("Tracked sessions"),
      ),
    true,
  );

  // The live region: an entity focus is announced with the catalog's wording.
  const entity = createWebClient({
    responses: [uiSnapshot()],
    hash: "#/current/llm?scope=tree",
  });
  await entity.start();
  const link = entity
    .element("view")
    .querySelectorAll("a")
    .find((anchor) => anchor.dataset.entity === "model:acme/alpha");
  assert.notEqual(link, undefined);
  entity.click(link as StubElement);
  assert.match(entity.element("announcement").textContent, /· Focused entity$/);
  assert.equal(
    entity.element("announcement").textContent.includes("undefined"),
    false,
  );
});

// ---------------------------------------------------------------------------
// client.js: the promoted IA, real navigation, and the availability filters
// ---------------------------------------------------------------------------

test("the route round-trips the Skills tab and the source entity kind", () => {
  const { route } = namespaces();
  assert.deepEqual(plain(route.tabs), ALL_TABS);
  const expected = "#/current/skills?scope=tree&entity=source%3Anpm%3Api-lens";
  assert.equal(
    route.serialize({
      section: "current",
      tab: "skills",
      scope: "tree",
      entity: { kind: "source", id: "npm:pi-lens" },
    }),
    expected,
  );
  const parsed = route.parse(expected, {
    scope: "tree",
    capabilities: CAPABILITIES,
    knownIds: ["npm:pi-lens", "build"],
  });
  assert.equal(parsed.notice, undefined);
  assert.deepEqual(plain(parsed.route.entity), {
    kind: "source",
    id: "npm:pi-lens",
  });
  assert.equal(route.serialize(parsed.route), expected);
  // A skill id round-trips the same way; an unknown kind is dropped, not echoed.
  const skill = route.parse(
    "#/current/skills?scope=tree&entity=skill%3Abuild",
    {
      scope: "tree",
      capabilities: CAPABILITIES,
      knownIds: ["build"],
    },
  );
  assert.deepEqual(plain(skill.route.entity), { kind: "skill", id: "build" });
  const unknown = route.parse(
    "#/current/skills?scope=tree&entity=widget%3Abuild",
    {
      scope: "tree",
      capabilities: CAPABILITIES,
      knownIds: ["build"],
    },
  );
  assert.equal("entity" in unknown.route, false);
  assert.equal(unknown.notice, undefined);
});

test("the tab strip carries the promoted information architecture", async () => {
  const harness = createWebClient({
    responses: [uiSnapshot()],
    hash: "#/current/overview?scope=tree",
  });
  await harness.start();
  assert.deepEqual(visibleTabs(harness), ALL_TABS);
  // Environment keeps Commands and Sources; Skills is a tab of its own.
  harness.click(tabLink(harness, "environment"));
  const subnav = harness
    .element("view")
    .querySelectorAll("button")
    .filter((button) => button.dataset.envTab !== undefined)
    .map((button) => button.dataset.envTab);
  assert.deepEqual(subnav, ["commands", "sources"]);
  harness.click(tabLink(harness, "skills"));
  assert.equal(
    harness.texts(harness.element("view")).join(" ").includes("build"),
    true,
  );
});

test("the Sources table labels the supplied tools, not observed calls", async () => {
  const harness = createWebClient({
    responses: [uiSnapshot()],
    hash: "#/current/environment?scope=tree",
  });
  await harness.start();
  const sources = harness
    .element("view")
    .querySelectorAll("button")
    .find((button) => button.dataset.envTab === "sources");
  assert.notEqual(sources, undefined);
  harness.click(sources as StubElement);
  const view = harness.element("view");
  const headers = view
    .querySelectorAll("th")
    .map((header) => header.textContent);
  assert.equal(headers.includes("Tools"), true);
  assert.equal(headers.includes("Tool calls"), false);
  const texts = harness.texts(view).join(" ");
  assert.equal(texts.includes("Sources"), true);
  assert.equal(texts.includes("Resource sources"), false);
});

test("no rendered control promises a route it does not have", async () => {
  const snapshot = uiSnapshot();
  for (const hash of [
    "#/current/overview?scope=tree",
    "#/current/llm?scope=tree",
    "#/current/tools?scope=tree",
    "#/current/skills?scope=tree",
    "#/current/integrations?scope=tree",
    "#/current/environment?scope=tree",
    "#/current/errors?scope=tree",
    "#/current/ledger?scope=tree",
    "#/history/overview",
    "#/global/overview",
  ]) {
    const harness = createWebClient({ responses: [snapshot], hash });
    await harness.start();
    if (hash.startsWith("#/history/")) await settle();
    const anchors = ["navigation", "tabs", "view"].flatMap((id) =>
      harness.element(id).querySelectorAll("a"),
    );
    assert.equal(anchors.length > 0, true, hash);
    for (const anchor of anchors) {
      const href = anchor.attributes.href ?? "";
      assert.match(href, /^#\/(current|history|global)\//, `${hash} ${href}`);
    }
  }
});

test("the Integrations view hides rows without telemetry evidence by default", async () => {
  const harness = createWebClient({
    responses: [uiSnapshot()],
    hash: "#/current/integrations?scope=tree",
  });
  await harness.start();
  const view = (): StubElement => harness.element("view");
  const texts = (): string => harness.texts(view()).join(" ");
  // The header row plus the two producers whose telemetry was observed.
  assert.equal(view().querySelectorAll("tr").length, 3);
  assert.equal(texts().includes("rtk"), false);
  assert.equal(texts().includes("2 shown · 1 hidden/unavailable"), true);
  const toggle = view()
    .querySelectorAll("button")
    .find((button) => button.dataset.filter === "withEvidence");
  assert.notEqual(toggle, undefined);
  assert.equal((toggle as StubElement).attributes["aria-pressed"], "true");
  harness.click(toggle as StubElement);
  assert.equal(view().querySelectorAll("tr").length, 4);
  assert.equal(texts().includes("rtk"), true);
  // Revealing a hidden row is view state: no route changes.
  assert.equal(harness.location.hash, "#/current/integrations?scope=tree");
  assert.equal(harness.fetches().length, 1);
});

test("the Skills view filters to invoked skills and never calls the rest unavailable", async () => {
  const harness = createWebClient({
    responses: [uiSnapshot()],
    hash: "#/current/skills?scope=tree",
  });
  await harness.start();
  const view = (): StubElement => harness.element("view");
  const texts = (): string => harness.texts(view()).join(" ");
  assert.equal(texts().includes("build"), true);
  assert.equal(texts().includes("deploy"), false);
  assert.equal(texts().includes("1 shown · 1 hidden"), true);
  // An installed skill nothing invoked is hidden by the invocation predicate,
  // never reported as unavailable.
  assert.equal(texts().includes("hidden/unavailable"), false);
  assert.equal(texts().includes("Invoked only"), true);
  const toggle = view()
    .querySelectorAll("button")
    .find((button) => button.dataset.filter === "invokedOnly");
  assert.notEqual(toggle, undefined);
  harness.click(toggle as StubElement);
  assert.equal(texts().includes("deploy"), true);
  assert.equal(texts().includes("2 shown · 0 hidden"), true);
});

const HISTORY_CURSOR_1 = "Y3Vyc29yLWE";
const HISTORY_CURSOR_2 = "Y3Vyc29yLWI";

async function startAt(
  harness: ReturnType<typeof createWebClient>,
  hash: string,
): Promise<void> {
  await harness.start();
  harness.location.hash = hash;
  harness.hashchange();
  await settle();
}

function historyPage(
  sessions: UiHistorySessionPage["sessions"],
  previousCursor: string | null,
  nextCursor: string | null,
  availability: UiHistorySessionPage["availability"] = "available",
): UiHistorySessionPage {
  return {
    kind: "history-sessions",
    schemaVersion: 1,
    availability,
    sessions,
    diagnostics: [],
    previousCursor,
    nextCursor,
  };
}

test("the History table hides unavailable sessions by default and reveals them", async () => {
  const harness = createWebClient({
    responses: [uiSnapshot()],
    hash: "#/history/overview",
  });
  await harness.start();
  await settle();
  const view = (): StubElement => harness.element("view");
  const membership = (): (string | undefined)[] =>
    view()
      .querySelectorAll("tr")
      .filter((row) => row.dataset.membership !== undefined)
      .map((row) => row.dataset.membership);
  assert.deepEqual(membership(), ["member"]);
  assert.equal(harness.texts(view()).join(" ").includes("session-b"), false);
  assert.equal(
    harness.texts(view()).join(" ").includes("1 shown · 1 hidden/unavailable"),
    true,
  );
  const toggle = view()
    .querySelectorAll("button")
    .find((button) => button.dataset.filter === "availableOnly");
  assert.notEqual(toggle, undefined);
  harness.click(toggle as StubElement);
  assert.deepEqual(membership(), ["member", "unknown"]);
  assert.equal(harness.texts(view()).join(" ").includes("session-b"), true);
});

test("History pages are authenticated, range-bound, route-backed, and reversible", async () => {
  const snapshot = uiSnapshot();
  const first = snapshot.history.sessions[0];
  assert.ok(first);
  const second = { ...first, sessionId: "session-c" };
  const pages = [
    historyPage([first], null, HISTORY_CURSOR_2),
    historyPage([second], HISTORY_CURSOR_1, null),
    historyPage([first], null, HISTORY_CURSOR_2),
  ];
  const harness = createWebClient({
    responses: [snapshot],
    historyPages: pages,
    hash: "#token=bootstrap-token",
  });
  await startAt(harness, "#/history/overview");

  const pageRequests = () =>
    harness
      .fetchRequests()
      .filter(({ url }) => url.startsWith("/api/v1/reports/sessions"));
  const resolved = snapshot.history.resolved;
  assert.deepEqual(
    pageRequests().map(({ url, method, authorization }) => ({
      url,
      method,
      authorization,
    })),
    [
      {
        url: `/api/v1/reports/sessions?from=${resolved?.from}&to=${resolved?.to}`,
        method: "GET",
        authorization: `Bearer ${RUNTIME_CAPABILITY}`,
      },
    ],
  );
  assert.equal(harness.element("history-previous").disabled, true);
  assert.equal(harness.element("history-next").disabled, false);
  assert.equal(
    harness.texts(harness.element("view")).join(" ").includes(first.sessionId),
    true,
  );

  harness.click(harness.element("history-next"));
  await settle();
  assert.equal(
    harness.location.hash,
    `#/history/overview?cursor=${HISTORY_CURSOR_2}`,
  );
  assert.equal(harness.element("history-previous").disabled, false);
  assert.equal(harness.element("history-next").disabled, true);
  assert.equal(
    harness.texts(harness.element("view")).join(" ").includes("session-c"),
    true,
  );
  assert.equal(
    pageRequests()[1]?.url.includes(`cursor=${HISTORY_CURSOR_2}`),
    true,
  );

  // Back/Forward events re-request the route's page rather than slicing a cached list.
  harness.location.hash = "#/history/overview";
  harness.popstate();
  await settle();
  assert.equal(harness.location.hash, "#/history/overview");
  assert.equal(
    harness.texts(harness.element("view")).join(" ").includes(first.sessionId),
    true,
  );
  assert.equal(pageRequests().length, 3);
});

test("History page renders a session whose composition carries recorded usage", async () => {
  const snapshot = uiSnapshot();
  const row = snapshot.history.sessions.find(
    (session) => session.view?.report !== undefined,
  );
  assert.ok(row?.view?.report);
  const report = row.view.report;
  // Every composition part key the server can emit, so a new key cannot be
  // rejected by the browser validator and blank a whole History page.
  const parts = [
    "generations",
    "toolResults",
    "compactions",
    "branchSummaries",
    "recordedUsage",
  ].map((key) => ({
    key,
    totalTokens: 7,
    cost: 0.5,
    confidence: "native" as const,
  }));
  const composition = {
    available: true,
    parts,
    total: { totalTokens: 35, cost: 2.5 },
    reconciles: true,
  };
  const recorded = {
    ...row,
    view: {
      ...row.view,
      report: { ...report, composition },
      range: { ...row.view.range, composition },
    },
  };
  const harness = createWebClient({
    responses: [snapshot],
    historyPages: [historyPage([recorded as typeof row], null, null)],
    hash: "#token=bootstrap-token",
  });
  await startAt(harness, "#/history/overview");
  assert.equal(harness.element("error").hidden, true);
  assert.equal(
    harness.texts(harness.element("view")).join(" ").includes(row.sessionId),
    true,
  );
});

test("A rejected History page names the failing row in the console and shows the banner", async () => {
  const snapshot = uiSnapshot();
  const row = snapshot.history.sessions[0];
  assert.ok(row);
  const invalid = { ...row, membership: "bogus" } as unknown as typeof row;
  const warnings: string[] = [];
  const harness = createWebClient({
    responses: [snapshot],
    historyPages: [historyPage([row, invalid], null, null)],
    hash: "#token=bootstrap-token",
    globals: {
      console: { warn: (message: string) => warnings.push(message) },
    },
  });
  await startAt(harness, "#/history/overview");
  assert.equal(harness.element("error").hidden, false);
  assert.deepEqual(warnings, [
    "Session Inspector: history page rejected (row 1 is invalid)",
  ]);
});

/** Adds recorded usage to every composition in a bundle, in place. */
function addRecordedUsage(node: unknown): void {
  if (typeof node !== "object" || node === null) return;
  const record = node as Record<string, unknown>;
  const composition = record.composition;
  if (typeof composition === "object" && composition !== null) {
    (composition as Record<string, unknown>).recordedUsage = {
      totalTokens: 7,
      cost: 0.5,
    };
  }
  for (const value of Object.values(record)) addRecordedUsage(value);
}

test("the client accepts the snapshot and History page the projection builds for recorded usage", async () => {
  const bundle = JSON.parse(
    readFileSync(
      new URL("../fixtures/bundles/inspector-bundle.json", import.meta.url),
      "utf8",
    ),
  ) as InspectorBundle;
  addRecordedUsage(bundle);
  const snapshot = projectInspectorUi({ projectName: "test-project", bundle });
  // The projection, not a hand-written fixture, must be what carries the part.
  assert.ok(JSON.stringify(snapshot).includes('"key":"recordedUsage"'));
  const harness = createWebClient({
    responses: [snapshot],
    historyPages: [historyPage(snapshot.history.sessions, null, null)],
    hash: "#token=bootstrap-token",
  });
  await startAt(harness, "#/history/overview");
  assert.equal(harness.element("error").hidden, true);
  assert.equal(
    harness.texts(harness.element("view")).join(" ").includes("session-a"),
    true,
  );
});

test("a failed snapshot request is named in the console by its status or error", async () => {
  for (const [fetchFailure, expected] of [
    ["http", "Session Inspector: snapshot rejected (HTTP 401)"],
    ["network", "Session Inspector: snapshot rejected (unknown error)"],
  ] as const) {
    const warnings: string[] = [];
    const harness = createWebClient({
      responses: [uiSnapshot()],
      fetchFailure,
      globals: {
        console: { warn: (message: string) => warnings.push(message) },
      },
    });
    await harness.start();
    assert.equal(harness.element("error").hidden, false);
    assert.deepEqual(warnings, [expected]);
  }
});

test("History page accepts bounded manifest diagnostics", async () => {
  const snapshot = uiSnapshot();
  const row = snapshot.history.sessions[0];
  assert.ok(row);
  const page = historyPage([row], null, null);
  page.diagnostics = ["manifest-unavailable"];
  const harness = createWebClient({
    responses: [snapshot],
    historyPages: [page],
    hash: "#token=bootstrap-token",
  });
  await startAt(harness, "#/history/overview");

  assert.equal(harness.element("loading").hidden, true);
  assert.equal(harness.element("error").hidden, true);
  assert.equal(
    harness.texts(harness.element("view")).join(" ").includes(row.sessionId),
    true,
  );
});

test("History page failures end loading and a later page request recovers", async () => {
  const initial = uiSnapshot();
  const row = initial.history.sessions[0];
  assert.ok(row);

  for (const failure of ["http", "invalid-dto", "json", "network"] as const) {
    const harness = createWebClient({ responses: [initial] });
    await harness.start();
    const originalFetch = harness.context.fetch as (
      url: string,
      init?: unknown,
    ) => Promise<unknown>;
    let shouldFail = true;
    harness.context.fetch = (url: string, init?: unknown) => {
      if (!url.startsWith("/api/v1/reports/sessions")) {
        return originalFetch(url, init);
      }
      if (!shouldFail) {
        return Promise.resolve({
          ok: true,
          json: async () => historyPage([row], null, null),
        });
      }
      if (failure === "network") {
        return Promise.reject(new TypeError("network failure"));
      }
      if (failure === "json") {
        return Promise.resolve({
          ok: true,
          json: async () => {
            throw new Error("bad JSON");
          },
        });
      }
      if (failure === "invalid-dto") {
        return Promise.resolve({
          ok: true,
          json: async () => ({ kind: "wrong" }),
        });
      }
      return Promise.resolve({
        ok: false,
        status: Number(failure),
        json: async () => null,
      });
    };

    harness.location.hash = "#/history/overview";
    harness.hashchange();
    await settle();
    assert.equal(harness.element("loading").hidden, true, failure);
    assert.equal(harness.element("error").hidden, false, failure);

    shouldFail = false;
    harness.hashchange();
    await settle();
    assert.equal(harness.element("loading").hidden, true, failure);
    assert.equal(harness.element("error").hidden, true, failure);
    assert.equal(
      harness.texts(harness.element("view")).join(" ").includes(row.sessionId),
      true,
      failure,
    );
  }
});

test("a stale History failure does not set the error state after leaving History", async () => {
  const harness = createWebClient({ responses: [uiSnapshot()] });
  await harness.start();
  const originalFetch = harness.context.fetch as (
    url: string,
    init?: unknown,
  ) => Promise<unknown>;
  let rejectPage: ((error: Error) => void) | undefined;
  harness.context.fetch = (url: string, init?: unknown) =>
    url.startsWith("/api/v1/reports/sessions")
      ? new Promise((_resolve, reject) => {
          rejectPage = reject;
        })
      : originalFetch(url, init);

  harness.location.hash = "#/history/overview";
  harness.hashchange();
  assert.ok(rejectPage);
  harness.location.hash = "#/current/overview";
  harness.hashchange();
  rejectPage(new Error("stale History response"));
  await settle();

  assert.equal(harness.element("loading").hidden, true);
  assert.equal(harness.element("error").hidden, true);
  assert.equal(harness.element("title").textContent, "A session, in focus.");
});

test("a page-cursor deep link loads its page before validating the selected session", async () => {
  const snapshot = uiSnapshot();
  const base = snapshot.history.sessions[0];
  assert.ok(base);
  const row = { ...base, sessionId: "session-on-page-two" };
  const initialHash = `#/history/overview?cursor=${HISTORY_CURSOR_2}&session=${row.sessionId}`;
  const harness = createWebClient({
    responses: [snapshot],
    historyPages: [historyPage([row], HISTORY_CURSOR_1, null)],
    hash: "#token=bootstrap-token",
  });
  await startAt(harness, initialHash);

  assert.equal(
    harness
      .fetchRequests()
      .some(
        ({ url }) =>
          url ===
          `/api/v1/reports/sessions?cursor=${HISTORY_CURSOR_2}&from=${snapshot.history.resolved?.from}&to=${snapshot.history.resolved?.to}`,
      ),
    true,
  );
  assert.equal(harness.location.hash, initialHash);
});

test("changing the History range resets its cursor and requests the resolved page range", async () => {
  const firstSnapshot = uiSnapshot();
  const nextSnapshot = uiSnapshot();
  if (nextSnapshot.history.resolved !== null) {
    nextSnapshot.history.resolved = {
      ...nextSnapshot.history.resolved,
      preset: 7,
      from: "2026-01-27",
      to: "2026-02-02",
    };
  }
  const row = firstSnapshot.history.sessions[0];
  assert.ok(row);
  const harness = createWebClient({
    responses: [firstSnapshot, nextSnapshot],
    historyPages: [
      historyPage([row], null, HISTORY_CURSOR_2),
      historyPage([row], null, null),
    ],
    hash: "#token=bootstrap-token",
  });
  await startAt(harness, `#/history/overview?cursor=${HISTORY_CURSOR_2}`);
  const sevenDay = harness
    .element("range")
    .querySelectorAll("button")
    .find((button) => button.dataset.days === "7");
  assert.notEqual(sevenDay, undefined);
  harness.click(sevenDay as StubElement);
  await settle();

  assert.equal(harness.location.hash, "#/history/overview?preset=7");
  const pageRequest = harness
    .fetchRequests()
    .filter(({ url }) => url.startsWith("/api/v1/reports/sessions"))
    .at(-1);
  assert.equal(
    pageRequest?.url,
    "/api/v1/reports/sessions?from=2026-01-27&to=2026-02-02",
  );
});

test("changing the History range preserves the selected session page cursor", async () => {
  const firstSnapshot = uiSnapshot();
  const nextSnapshot = uiSnapshot();
  if (nextSnapshot.history.resolved !== null) {
    nextSnapshot.history.resolved = {
      ...nextSnapshot.history.resolved,
      preset: 7,
      from: "2026-01-27",
      to: "2026-02-02",
    };
  }
  const base = firstSnapshot.history.sessions[0];
  assert.ok(base);
  const selected = { ...base, sessionId: "session-on-page-two" };
  const initialHash = `#/history/overview?cursor=${HISTORY_CURSOR_2}&session=${selected.sessionId}`;
  const harness = createWebClient({
    responses: [firstSnapshot, nextSnapshot],
    historyPages: [
      historyPage([selected], HISTORY_CURSOR_1, null),
      historyPage([selected], HISTORY_CURSOR_1, null),
    ],
    hash: "#token=bootstrap-token",
  });
  await startAt(harness, initialHash);
  assert.equal(harness.location.hash, initialHash);

  const sevenDay = harness
    .element("range")
    .querySelectorAll("button")
    .find((button) => button.dataset.days === "7");
  assert.notEqual(sevenDay, undefined);
  harness.click(sevenDay as StubElement);
  await settle();

  assert.equal(
    harness.location.hash,
    `#/history/overview?preset=7&cursor=${HISTORY_CURSOR_2}&session=${selected.sessionId}`,
  );
  const pageRequest = harness
    .fetchRequests()
    .filter(({ url }) => url.startsWith("/api/v1/reports/sessions"))
    .at(-1);
  assert.equal(
    pageRequest?.url,
    `/api/v1/reports/sessions?cursor=${HISTORY_CURSOR_2}&from=2026-01-27&to=2026-02-02`,
  );
});

test("the authorized project name is visible text and updates from a live delta", async () => {
  const snapshot = uiSnapshot();
  snapshot.projectName = "<img src=x onerror=alert(1)>";
  const harness = createWebClient({
    responses: [snapshot],
    etags: [ETAG_1],
    hash: "#token=bootstrap-token",
  });
  assert.equal(harness.element("project-name").textContent, "");
  assert.equal(harness.element("project-name").hidden, true);
  await harness.start();
  assert.equal(
    harness.element("project-name").textContent,
    "<img src=x onerror=alert(1)>",
  );
  assert.equal(
    (harness.context.document as { title: string }).title,
    "Pi Session Inspector — <img src=x onerror=alert(1)>",
  );

  harness.openSocket();
  harness.receiveSocket({ type: "ready", etag: ETAG_1 });
  harness.receiveSocket({
    type: "delta",
    baseEtag: ETAG_1,
    etag: ETAG_2,
    changes: { projectName: "new-project" },
  });
  assert.equal(harness.element("project-name").textContent, "new-project");
  assert.equal(
    (harness.context.document as { title: string }).title,
    "Pi Session Inspector — new-project",
  );
});

// ---------------------------------------------------------------------------
// The Agents execution view: Tree | Table, run containers, and the session root
// ---------------------------------------------------------------------------

const CONTAINER_ID = `subagent-${"f".repeat(64)}`;

/**
 * One run row as L2 publishes it. The parent verdict is an input here: L2 owns
 * it, and these tests render what it published rather than re-deriving it.
 */
function agentRow(input: {
  id: string;
  parentId?: string | null;
  parent?: UiAgentParent;
  agent?: string | null;
  status?: UiAgentRow["status"];
  model?: string | null;
  thinking?: string | null;
  artifacts?: UiAgentRow["artifacts"];
  tokens?: number | null;
  cost?: number | null;
  durationMs?: number | null;
  durationLabel?: string | null;
  generations?: number | null;
  toolCalls?: number | null;
  errorCount?: number | null;
  effortCoverage?: UiAgentRow["effortCoverage"];
}): UiAgentRow {
  const tokens = input.tokens === undefined ? null : input.tokens;
  const cost = input.cost === undefined ? null : input.cost;
  return {
    id: input.id,
    parentId: input.parentId ?? null,
    agent: input.agent === undefined ? "worker" : input.agent,
    status: input.status ?? "succeeded",
    confidence: "native",
    artifacts: input.artifacts ?? null,
    observedAt: null,
    evidenceToolId: null,
    model: input.model === undefined ? null : input.model,
    thinking: input.thinking === undefined ? null : input.thinking,
    failure: null,
    usage:
      tokens === null && cost === null
        ? null
        : { totalTokens: tokens ?? 0, cost: cost ?? 0 },
    durationMs: input.durationMs ?? null,
    durationLabel: input.durationLabel ?? null,
    generations: input.generations ?? null,
    toolCalls: input.toolCalls ?? null,
    errorCount: input.errorCount ?? null,
    effortCoverage: input.effortCoverage ?? {
      duration: input.durationMs == null ? "unavailable" : "partial",
      generations: input.generations == null ? "unavailable" : "partial",
      tools: input.toolCalls == null ? "unavailable" : "partial",
      errors: input.errorCount == null ? "unavailable" : "partial",
      usage: tokens === null ? "unavailable" : "partial",
      cost: cost === null ? "unavailable" : "partial",
    },
    parent: input.parent ?? "none",
  };
}

/** The DTO a run row arrives in: the fixture range, replaced with these rows. */
function treeSnapshot(rows: readonly UiAgentRow[]): InspectorUiSnapshot {
  const snapshot = uiSnapshot();
  const range = snapshot.current.tree.range;
  if (range === undefined) throw new Error("fixture must carry a tree range");
  range.agents = [...rows];
  const byStatus = {
    succeeded: 0,
    failed: 0,
    interrupted: 0,
    running: 0,
    unknown: 0,
  };
  let withUsage = 0;
  for (const row of rows) {
    byStatus[row.status] += 1;
    if (row.usage !== null) withUsage += 1;
  }
  range.childUsage = {
    runsTotal: rows.length,
    runsWithUsage: withUsage,
    totalTokens: null,
    cost: null,
    failedCost: null,
    failedRunsWithUsage: 0,
    byStatus,
  };
  return snapshot;
}

/** Every text the rendered view shows, in one string. */
function viewText(harness: Harness): string {
  return harness.texts(harness.element("view")).join(" ");
}

/** The Agents view switch button for one mode. */
function viewButton(harness: Harness, mode: string): StubElement {
  const found = harness
    .element("view")
    .querySelectorAll("button")
    .find((button) => button.dataset.agentsView === mode);
  if (found === undefined) throw new Error(`no ${mode} control`);
  return found;
}

/**
 * One tree row's toggle, by the name the row's own words produce. A run's name
 * carries its status and a container's its child count, because the role alone
 * is not unique across rows.
 */
function treeToggle(harness: Harness, name: string): StubElement {
  const found = harness
    .element("view")
    .querySelectorAll("button")
    .find(
      (button) =>
        button.attributes["aria-label"] === `Collapse ${name}` ||
        button.attributes["aria-label"] === `Expand ${name}`,
    );
  if (found === undefined) throw new Error(`no toggle for ${name}`);
  return found;
}

/** The name a run row's toggle carries: its role and its own status. */
function runToggleName(agent: string, status = "Succeeded"): string {
  return `${agent} · ${status}`;
}

/** The rendered tree rows, as their identity text. */
function treeRows(harness: Harness): string[] {
  return harness
    .element("view")
    .querySelectorAll("li")
    .map((row) => row.dataset.treeRow ?? "");
}

function durationSortControl(
  harness: ReturnType<typeof createWebClient>,
): StubElement {
  const found = harness
    .element("view")
    .querySelectorAll("select")
    .find((select) =>
      select
        .querySelectorAll("option")
        .some((option) => option.value === "duration-desc"),
    );
  if (found === undefined) throw new Error("no duration sort control");
  return found;
}

function agentTableRunNames(
  harness: ReturnType<typeof createWebClient>,
  candidates: readonly string[],
): string[] {
  return harness
    .element("view")
    .querySelectorAll("tr")
    .flatMap((row) => {
      const firstCell = row.querySelectorAll("td")[0];
      if (firstCell === undefined) return [];
      const text = harness.texts(firstCell).join(" ").trim();
      const name = candidates.find((candidate) => candidate === text);
      return name === undefined ? [] : [name];
    });
}

test("detached disposition stays separate from terminal status in Agents tree and table", async () => {
  const run = {
    ...agentRow({
      id: `subagent-${"f".repeat(64)}`,
      agent: "reviewer",
      status: "succeeded",
    }),
    executionDisposition: "detached",
  } as UiAgentRow;
  const harness = createWebClient({
    responses: [treeSnapshot([run])],
    hash: "#/current/llm?scope=tree&preset=7",
  });
  await harness.start();

  assert.equal(viewText(harness).includes("Detached"), true);
  assert.equal(viewText(harness).includes("Succeeded"), true);
  harness.click(viewButton(harness, "table"));
  assert.equal(viewText(harness).includes("Detached"), true);
  assert.equal(viewText(harness).includes("Succeeded"), true);
});

test("the Agents view is a Tree by default and keeps the table one click away", async () => {
  const parentId = `subagent-${"1".repeat(64)}`;
  const childId = `subagent-${"2".repeat(64)}`;
  const harness = createWebClient({
    responses: [
      treeSnapshot([
        agentRow({ id: parentId, agent: "reviewer" }),
        agentRow({
          id: childId,
          agent: "scout",
          parentId,
          parent: "in-range",
          durationMs: 1234,
          durationLabel: "1.2 s",
          toolCalls: 3,
          tokens: 5,
          cost: 0.01,
          effortCoverage: {
            duration: "partial",
            generations: "unavailable",
            tools: "partial",
            errors: "unavailable",
            usage: "partial",
            cost: "partial",
          },
        }),
        agentRow({
          id: `subagent-${"6".repeat(64)}`,
          agent: "writer",
          parentId,
          parent: "in-range",
        }),
      ]),
    ],
    hash: "#/current/llm?scope=tree&preset=7",
  });
  await harness.start();

  assert.equal(viewButton(harness, "tree").attributes["aria-pressed"], "true");
  assert.equal(
    viewButton(harness, "table").attributes["aria-pressed"],
    "false",
  );
  // The tree nests the child in its parent's own list, not in a flat list.
  const child = harness
    .element("view")
    .querySelectorAll("li")
    .find((row) => row.dataset.treeRow === childId);
  if (child === undefined) throw new Error("the nested run must be rendered");
  const parentRow = child.parentNode?.parentNode;
  assert.equal(parentRow?.dataset.treeRow, parentId);
  for (const value of [
    "Known 1.2 s",
    "Known 3",
    "Known 5 tokens",
    "Known $0.01",
    "1 run with Known duration",
    "1 run with Known tool-call count",
    "1 run with duration Unavailable",
    "1 run with tool-call count Unavailable",
  ]) {
    assert.equal(viewText(harness).includes(value), true, value);
  }

  // Table keeps the same run values and coverage as the tree.
  harness.click(viewButton(harness, "table"));
  const tableText = viewText(harness);
  for (const value of [
    "Duration",
    "Generations",
    "Tool calls",
    "Error count",
    "Effort coverage",
    "Known 1.2 s",
    "Known 3",
    "Known 5",
    "Known $0.01",
    "Unavailable",
    "duration partial",
    "generations unavailable",
    "tools partial",
    "errors unavailable",
    "usage partial",
    "cost partial",
  ]) {
    assert.equal(tableText.includes(value), true, value);
  }

  // Table is a real route: it survives a reload and Back restores the tree.
  harness.click(viewButton(harness, "table"));
  assert.equal(harness.location.hash.includes("view=table"), true);
  assert.equal(
    harness.element("view").querySelectorAll("table").length > 0,
    true,
  );
  assert.equal(harness.element("view").querySelectorAll("ul").length, 0);

  harness.click(viewButton(harness, "tree"));
  assert.equal(harness.location.hash.includes("view=table"), false);
  assert.equal(harness.element("view").querySelectorAll("ul").length > 0, true);
});

test("a collapsed branch hides its children and states what it hides", async () => {
  const parentId = `subagent-${"3".repeat(64)}`;
  const failedId = `subagent-${"4".repeat(64)}`;
  const harness = createWebClient({
    responses: [
      treeSnapshot([
        agentRow({ id: parentId, agent: "reviewer" }),
        agentRow({
          id: failedId,
          agent: "scout",
          parentId,
          parent: "in-range",
          status: "failed",
        }),
        agentRow({
          id: `subagent-${"5".repeat(64)}`,
          agent: "worker",
          parentId,
          parent: "in-range",
        }),
      ]),
    ],
    hash: "#/current/llm?scope=tree&preset=7",
  });
  await harness.start();
  const toggle = treeToggle(harness, runToggleName("reviewer"));
  assert.equal(toggle.attributes["aria-expanded"], "true");
  assert.equal(viewText(harness).includes("scout"), true);

  harness.click(toggle);
  const collapsed = treeToggle(harness, runToggleName("reviewer"));
  assert.equal(collapsed.attributes["aria-expanded"], "false");
  // A hidden failure is never silently hidden: the summary states it.
  assert.equal(viewText(harness).includes("scout"), false);
  assert.equal(viewText(harness).includes("2 descendants"), true);
  assert.equal(viewText(harness).includes("1 failed"), true);

  harness.click(treeToggle(harness, runToggleName("reviewer")));
  assert.equal(
    treeToggle(harness, runToggleName("reviewer")).attributes["aria-expanded"],
    "true",
  );
  assert.equal(viewText(harness).includes("scout"), true);
});

test("children of one run container group under a node that is not an agent", async () => {
  const harness = createWebClient({
    responses: [
      treeSnapshot([
        agentRow({
          id: `subagent-${"6".repeat(64)}`,
          agent: "reviewer",
          parentId: CONTAINER_ID,
          parent: "orchestration-run",
        }),
        agentRow({
          id: `subagent-${"7".repeat(64)}`,
          agent: "worker",
          parentId: CONTAINER_ID,
          parent: "orchestration-run",
          status: "failed",
        }),
        agentRow({
          id: `subagent-${"8".repeat(64)}`,
          agent: "scout",
          parentId: CONTAINER_ID,
          parent: "orchestration-run",
        }),
      ]),
    ],
    hash: "#/current/llm?scope=tree&preset=7",
  });
  await harness.start();
  const text = viewText(harness);
  assert.equal(text.includes("Run container"), true);
  assert.equal(text.includes("3 children"), true);
  assert.equal(text.includes("1 failed"), true);
  // The container is a group node; each child is its own row.
  assert.equal(treeRows(harness).filter((row) => row !== "").length, 3);
  // Its disclosure control is named by the same words the row shows, plus the
  // ordinal that tells two equally-sized groups apart.
  const containerToggle = treeToggle(harness, "Run container 1 · 3 children");
  assert.equal(containerToggle.attributes["aria-expanded"], "true");
  // A group node is never a run row: it carries no run identity at all.
  const container = harness
    .element("view")
    .querySelectorAll("li")
    .find((row) => row.className.includes("is-container"));
  if (container === undefined) throw new Error("the container row must exist");
  assert.equal(container.dataset.treeRow, undefined);
  assert.equal(
    container.closest("[data-entity]"),
    null,
    "the container is not an entity",
  );
  const groupLabel = harness
    .element("view")
    .querySelectorAll("span")
    .find((span) => span.className.includes("tree-group"));
  assert.notEqual(groupLabel, undefined);
  assert.equal(
    harness
      .element("view")
      .querySelectorAll("span")
      .some((span) => span.dataset.entity === `agent:${CONTAINER_ID}`),
    false,
  );
  // The producer's container identity is never rendered.
  assert.equal(text.includes(CONTAINER_ID), false);
  // Every child is a real agent row, and there are exactly three of them.
  assert.equal(
    harness
      .element("view")
      .querySelectorAll("span")
      .filter((span) => (span.dataset.entity ?? "").startsWith("agent:"))
      .length,
    3,
  );
});

test("a single child of a run container is flattened, stating its parent verdict", async () => {
  const harness = createWebClient({
    responses: [
      treeSnapshot([
        agentRow({
          id: `subagent-${"9".repeat(64)}`,
          agent: "worker",
          parentId: CONTAINER_ID,
          parent: "orchestration-run",
        }),
      ]),
    ],
    hash: "#/current/llm?scope=tree&preset=7",
  });
  await harness.start();
  const text = viewText(harness);
  // The run is rendered as one tree row of its own, with no group node around it.
  assert.equal(treeRows(harness).filter((row) => row !== "").length, 1);
  assert.equal(text.includes("Run container"), false);
  assert.equal(text.includes("Parent: orchestration run"), true);
  assert.equal(text.includes(CONTAINER_ID), false);
});

test("the session root summarizes one model without claiming a launch", async () => {
  const harness = createWebClient({
    responses: [
      treeSnapshot([
        agentRow({
          id: `subagent-${"a".repeat(64)}`,
          agent: "worker",
          model: "terraform-luna",
          thinking: "high",
          tokens: 34_477,
          cost: 0.004893924,
        }),
      ]),
    ],
    hash: "#/current/llm?scope=tree&preset=7",
  });
  await harness.start();
  const text = viewText(harness);
  assert.equal(text.includes("Primary session"), true);
  assert.equal(text.includes("alpha · 2 generations"), true);
  assert.equal(text.includes("1,200 tokens"), true);
  assert.equal(text.includes("$0.24"), true);
  // The child's own model, tokens, and cost are its own row's figures.
  assert.equal(text.includes("terraform-luna · high"), true);
  assert.equal(text.includes("34,477 tokens"), true);
  assert.equal(text.includes("$0.0049"), true);
  assert.equal(/\$0\.00(?!\d)/.test(text), false);
});

test("several session models are listed, never reduced to one primary model", async () => {
  const snapshot = treeSnapshot([
    agentRow({ id: `subagent-${"b".repeat(64)}`, agent: "worker" }),
  ]);
  const range = snapshot.current.tree.range;
  if (range === undefined) throw new Error("fixture must carry a tree range");
  range.models = [
    {
      provider: "acme",
      model: "alpha",
      generations: 287,
      totalTokens: 1000,
      cost: 0.2,
    },
    {
      provider: "acme",
      model: "luna",
      generations: 15,
      totalTokens: 200,
      cost: 0.04,
    },
  ];
  const harness = createWebClient({
    responses: [snapshot],
    hash: "#/current/llm?scope=tree&preset=7",
  });
  await harness.start();
  const text = viewText(harness);
  assert.equal(text.includes("2 models used"), true);
  const models = harness
    .element("view")
    .querySelectorAll("button")
    .find((button) => button.textContent === "Models");
  if (models === undefined) throw new Error("the models detail must exist");
  assert.equal(models.attributes["aria-expanded"], "false");
  // The detail names each model's own generations; neither is called primary.
  assert.equal(text.includes("alpha · 287 generations"), false);
  harness.click(models);
  const expanded = viewText(harness);
  assert.equal(expanded.includes("alpha · 287 generations"), true);
  assert.equal(expanded.includes("luna · 15 generations"), true);
  // The root stays the session's own root: no model is promoted to its label.
  assert.equal(expanded.includes("Primary session"), true);
  assert.equal(expanded.includes("2 models used"), true);
});

test("search keeps the ancestors a matching child needs, and marks them as context", async () => {
  const parentId = `subagent-${"c".repeat(64)}`;
  const harness = createWebClient({
    responses: [
      treeSnapshot([
        agentRow({ id: parentId, agent: "reviewer", model: "deepseek" }),
        agentRow({
          id: `subagent-${"d".repeat(64)}`,
          agent: "scout",
          parentId,
          parent: "in-range",
          model: "terraform-luna",
        }),
        agentRow({ id: `subagent-${"e".repeat(64)}`, agent: "worker" }),
      ]),
    ],
    hash: "#/current/llm?scope=tree&preset=7",
  });
  await harness.start();
  const search = harness.element("search");
  search.value = "scout";
  harness.input(search);
  const text = viewText(harness);
  assert.equal(text.includes("reviewer"), true);
  assert.equal(text.includes("scout"), true);
  assert.equal(text.includes("worker"), false);
  assert.equal(text.includes("context"), true);
  assert.equal(text.includes("1 of 3 runs match"), true);
});

test("a status and a model filter keep the same ancestor context", async () => {
  const parentId = `subagent-${"1a".repeat(32)}`;
  const harness = createWebClient({
    responses: [
      treeSnapshot([
        agentRow({ id: parentId, agent: "reviewer", model: "deepseek" }),
        agentRow({
          id: `subagent-${"1b".repeat(32)}`,
          agent: "scout",
          parentId,
          parent: "in-range",
          model: "terraform-luna",
          status: "failed",
        }),
      ]),
    ],
    hash: "#/current/llm?scope=tree&preset=7",
  });
  await harness.start();
  const model = harness.element("agent-model");
  model.value = "terraform-luna";
  harness.change(model);
  assert.equal(viewText(harness).includes("reviewer"), true);
  assert.equal(viewText(harness).includes("1 of 2 runs match"), true);

  const status = harness.element("agent-status");
  status.value = "succeeded";
  harness.change(status);
  const text = viewText(harness);
  assert.equal(text.includes("0 of 2 runs match"), true);
  assert.equal(text.includes("No run matches"), true);

  const all = harness.element("agent-status");
  all.value = "";
  harness.change(all);
  assert.equal(viewText(harness).includes("scout"), true);
});

test("an unavailable child model and partial child usage stay stated, never blank", async () => {
  const parentId = `subagent-${"1c".repeat(32)}`;
  const harness = createWebClient({
    responses: [
      treeSnapshot([
        agentRow({ id: parentId, agent: "reviewer" }),
        agentRow({
          id: `subagent-${"1d".repeat(32)}`,
          agent: "scout",
          parentId,
          parent: "in-range",
        }),
      ]),
    ],
    hash: "#/current/llm?scope=tree&preset=7",
  });
  await harness.start();
  const text = viewText(harness);
  assert.equal(text.includes("Unavailable"), true);
  assert.equal(text.includes("Tokens: Unavailable"), true);
  assert.equal(text.includes("Cost (USD): Unavailable"), true);
  // The coverage fraction is L2's own figure and is never implied complete.
  assert.equal(text.includes("0 of 2 runs reported usage"), true);
});

test("duration coverage filtering keeps ancestor context and narrows visible coverage counts", async () => {
  const parentId = `subagent-${"31".repeat(32)}`;
  const snapshot = treeSnapshot([
    agentRow({ id: parentId, agent: "reviewer" }),
    agentRow({
      id: `subagent-${"32".repeat(32)}`,
      agent: "scout",
      parentId,
      parent: "in-range",
      durationMs: 1234,
      durationLabel: "1.2 s",
    }),
    agentRow({ id: `subagent-${"33".repeat(32)}`, agent: "worker" }),
  ]);
  const range = snapshot.current.tree.range;
  if (range === undefined) throw new Error("fixture must carry a tree range");
  const originalAgents = structuredClone(range.agents);
  const originalTotals = structuredClone(range.totals);
  const originalChildUsage = structuredClone(range.childUsage);
  const harness = createWebClient({
    responses: [snapshot],
    hash: "#/current/llm?scope=tree&preset=7",
  });
  await harness.start();

  const coverage = harness.element("agent-duration-coverage");
  coverage.value = "known";
  harness.change(coverage);

  const text = viewText(harness);
  assert.equal(text.includes("reviewer"), true);
  assert.equal(text.includes("scout"), true);
  assert.equal(text.includes("worker"), false);
  assert.equal(text.includes("context"), true);
  assert.equal(text.includes("1 of 3 runs match"), true);
  assert.equal(text.includes("1 run with Known duration"), true);
  assert.equal(text.includes("2 runs with duration Unavailable"), false);
  assert.deepEqual(range.agents, originalAgents);
  assert.deepEqual(range.totals, originalTotals);
  assert.deepEqual(range.childUsage, originalChildUsage);

  coverage.value = "unavailable";
  harness.change(coverage);
  const unavailableText = viewText(harness);
  assert.equal(unavailableText.includes("reviewer"), true);
  assert.equal(unavailableText.includes("scout"), false);
  assert.equal(unavailableText.includes("worker"), true);
  assert.equal(unavailableText.includes("2 of 3 runs match"), true);
  assert.deepEqual(range.agents, originalAgents);
  assert.deepEqual(range.totals, originalTotals);
  assert.deepEqual(range.childUsage, originalChildUsage);
  assert.deepEqual(range.totals, originalTotals);
  assert.deepEqual(range.childUsage, originalChildUsage);
});

test("duration sort is route-backed, unavailable-last, stable, and reloadable", async () => {
  const rows = [
    agentRow({
      id: "duration-z",
      agent: "Tie Z",
      durationMs: 25,
      durationLabel: "25 ms",
    }),
    agentRow({ id: "duration-missing", agent: "Missing" }),
    agentRow({
      id: "duration-a",
      agent: "Tie A",
      durationMs: 25,
      durationLabel: "25 ms",
    }),
    agentRow({ id: "duration-unavailable", agent: "Unavailable" }),
    agentRow({
      id: "duration-short",
      agent: "Short",
      durationMs: 5,
      durationLabel: "5 ms",
    }),
  ];
  const snapshot = treeSnapshot(rows);
  const range = snapshot.current.tree.range;
  if (range === undefined) throw new Error("fixture must carry a tree range");
  const originalAgents = structuredClone(range.agents);
  const names = ["Tie A", "Tie Z", "Short", "Missing", "Unavailable"];
  const harness = createWebClient({
    responses: [snapshot],
    hash: "#/current/llm?scope=tree&view=table",
  });
  await harness.start();

  const sort = durationSortControl(harness);
  sort.value = "duration-desc";
  harness.change(sort);

  assert.equal(
    harness.location.hash,
    "#/current/llm?scope=tree&view=table&sort=duration-desc",
  );
  assert.deepEqual(agentTableRunNames(harness, names), names);
  assert.deepEqual(range.agents, originalAgents);

  const reloaded = createWebClient({
    responses: [treeSnapshot(rows)],
    hash: harness.location.hash,
  });
  await reloaded.start();
  const reloadedSort = durationSortControl(reloaded);
  assert.equal(reloaded.location.hash, harness.location.hash);
  assert.equal(
    reloadedSort
      .querySelectorAll("option")
      .some((option) => option.value === "duration-desc" && option.selected),
    true,
  );
  assert.deepEqual(agentTableRunNames(reloaded, names), names);
});

test("a nested agent is revealed by its route, even in a collapsed forest", async () => {
  const rows: UiAgentRow[] = [];
  for (let index = 0; index < 60; index += 1) {
    rows.push(agentRow({ id: `root-${index}`, agent: `root-${index}` }));
    rows.push(
      agentRow({
        id: `child-${index}`,
        agent: `child-${index}`,
        parentId: `root-${index}`,
        parent: "in-range",
      }),
    );
  }
  // One deep target, three levels down a branch of its own.
  rows.push(agentRow({ id: "deep-root", agent: "deep-root" }));
  rows.push(
    agentRow({
      id: "deep-mid",
      agent: "deep-mid",
      parentId: "deep-root",
      parent: "in-range",
    }),
  );
  rows.push(
    agentRow({
      id: "deep-target",
      agent: "deep-target",
      parentId: "deep-mid",
      parent: "in-range",
    }),
  );
  const started = process.hrtime.bigint();
  const harness = createWebClient({
    responses: [treeSnapshot(rows)],
    hash: "#/current/llm?scope=tree&preset=7&entity=agent%3Adeep-target",
  });
  await harness.start();
  const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
  // 123 runs, progressively disclosed: the ancestors of the focused run are
  // expanded, and nothing else is.
  assert.equal(treeRows(harness).includes("deep-target"), true);
  assert.equal(harness.activeElement()?.dataset.entity, "agent:deep-target");
  assert.equal(
    harness.element("view").querySelectorAll(".entity-focus").length,
    1,
  );
  const rendered = treeRows(harness).filter((row) => row !== "").length;
  // Exactly the disclosed set: the 61 top-level rows, plus the two ancestors the
  // route opens to reveal its target. A collapsed forest renders no more.
  assert.equal(rendered, 63);
  assert.equal(elapsedMs < 5000, true, `${elapsedMs}ms`);
});

test("focusing an agent never pins the view, and Back restores what it showed", async () => {
  const parentId = `subagent-${"2a".repeat(32)}`;
  const childId = `subagent-${"2b".repeat(32)}`;
  const harness = createWebClient({
    responses: [
      treeSnapshot([
        agentRow({ id: parentId, agent: "reviewer" }),
        agentRow({
          id: childId,
          agent: "scout",
          parentId,
          parent: "in-range",
        }),
      ]),
    ],
    hash: `#/current/llm?scope=tree&preset=7&entity=agent%3A${childId}`,
  });
  await harness.start();
  assert.equal(harness.activeElement()?.dataset.entity, `agent:${childId}`);

  // A focused entity keeps the reader free to change the view it is shown in.
  harness.click(viewButton(harness, "table"));
  assert.equal(
    harness.location.hash,
    `#/current/llm?scope=tree&view=table&preset=7&entity=agent%3A${childId}`,
  );
  assert.equal(
    harness.element("view").querySelectorAll("table").length > 0,
    true,
  );
  assert.equal(harness.activeElement()?.dataset.entity, `agent:${childId}`);
  assert.equal(
    harness.element("view").querySelectorAll(".entity-focus").length,
    1,
  );

  // Back returns to the tree the reader came from, with the same focused row.
  harness.location.hash = `#/current/llm?scope=tree&preset=7&entity=agent%3A${childId}`;
  harness.popstate();
  assert.equal(harness.element("view").querySelectorAll("ul").length > 0, true);
  assert.equal(harness.activeElement()?.dataset.entity, `agent:${childId}`);
});

test("a zero cost is the only cost that renders as zero", async () => {
  const harness = createWebClient({
    responses: [
      treeSnapshot([
        agentRow({
          id: `subagent-${"3a".repeat(32)}`,
          agent: "worker",
          tokens: 12,
          cost: 0,
        }),
        agentRow({
          id: `subagent-${"3b".repeat(32)}`,
          agent: "reviewer",
          tokens: 34_477,
          cost: 0.004893924,
        }),
      ]),
    ],
    hash: "#/current/llm?scope=tree&preset=7",
  });
  await harness.start();
  assert.equal(/\$0\.00(?!\d)/.test(viewText(harness)), true);
  assert.equal(viewText(harness).includes("$0.0049"), true);
  // The same rule holds in the table view of the same rows.
  harness.click(viewButton(harness, "table"));
  assert.equal(/\$0\.00(?!\d)/.test(viewText(harness)), true);
  assert.equal(viewText(harness).includes("$0.0049"), true);
});

test("a filter keeps the tree open, so a disclosure control never stands dead", async () => {
  const parentId = `subagent-${"6a".repeat(32)}`;
  const harness = createWebClient({
    responses: [
      treeSnapshot([
        agentRow({ id: parentId, agent: "reviewer" }),
        agentRow({
          id: `subagent-${"6b".repeat(32)}`,
          agent: "scout",
          parentId,
          parent: "in-range",
        }),
      ]),
    ],
    hash: "#/current/llm?scope=tree&preset=7",
  });
  await harness.start();
  assert.notEqual(treeToggle(harness, runToggleName("reviewer")), undefined);
  const search = harness.element("search");
  search.value = "scout";
  harness.input(search);
  // Every level a filter matches is held open, so no row offers a toggle whose
  // state the reader could not change; the counts still state what is shown.
  assert.equal(
    harness
      .element("view")
      .querySelectorAll("button")
      .filter((button) => button.dataset.treeToggle !== undefined).length,
    0,
  );
  assert.equal(viewText(harness).includes("reviewer"), true);
  assert.equal(viewText(harness).includes("context"), true);
});

test("a collapsed session root states how many runs it holds", async () => {
  const parentId = `subagent-${"7a".repeat(32)}`;
  const harness = createWebClient({
    responses: [
      treeSnapshot([
        agentRow({ id: parentId, agent: "reviewer" }),
        agentRow({
          id: `subagent-${"7b".repeat(32)}`,
          agent: "scout",
          parentId,
          parent: "in-range",
          status: "failed",
        }),
      ]),
    ],
    hash: "#/current/llm?scope=tree&preset=7",
  });
  await harness.start();
  const root = treeToggle(harness, "Primary session");
  assert.equal(root.attributes["aria-expanded"], "true");
  harness.click(root);
  const text = viewText(harness);
  assert.equal(
    treeToggle(harness, "Primary session").attributes["aria-expanded"],
    "false",
  );
  assert.equal(text.includes("2 descendants"), true);
  assert.equal(text.includes("1 failed"), true);
  // The hidden runs are gone from the page, and the session's own figures stay.
  assert.equal(text.includes("scout"), false);
  assert.equal(text.includes("alpha · 2 generations"), true);
});

test("a truncated range qualifies the session root's own figures", async () => {
  const snapshot = treeSnapshot([
    agentRow({ id: `subagent-${"8a".repeat(32)}`, agent: "worker" }),
  ]);
  const range = snapshot.current.tree.range;
  if (range === undefined) throw new Error("fixture must carry a tree range");
  range.truncated = true;
  const harness = createWebClient({
    responses: [snapshot],
    hash: "#/current/llm?scope=tree&preset=7",
  });
  await harness.start();
  const text = viewText(harness);
  // L2 decided the range is partial, so the figures the range cannot complete
  // are named as known exactly as the Overview cards name them.
  assert.equal(text.includes("Known tokens: 1,200"), true);
  assert.equal(text.includes("Known native cost: $0.24"), true);
  assert.equal(text.includes("1,200 tokens"), false);
});

test("a capped model list states that it lists rather than how many ran", async () => {
  const snapshot = treeSnapshot([
    agentRow({ id: `subagent-${"8b".repeat(32)}`, agent: "worker" }),
  ]);
  const range = snapshot.current.tree.range;
  if (range === undefined) throw new Error("fixture must carry a tree range");
  range.models = [
    {
      provider: "acme",
      model: "alpha",
      generations: 287,
      totalTokens: 1000,
      cost: 0.2,
    },
    {
      provider: "acme",
      model: "luna",
      generations: 15,
      totalTokens: 200,
      cost: 0.04,
    },
  ];
  range.modelsTruncated = true;
  const harness = createWebClient({
    responses: [snapshot],
    hash: "#/current/llm?scope=tree&preset=7",
  });
  await harness.start();
  const text = viewText(harness);
  assert.equal(text.includes("2 models listed"), true);
  assert.equal(text.includes("models used"), false);
  // Inside the hierarchy the caveat is stated once, on the root row that is
  // always visible, and not repeated in the Models detail. (The Models table
  // above carries its own footnote for its own capped table.)
  const caveat = createTranslator("en")("models.truncated");
  const tree = harness
    .element("view")
    .querySelectorAll("ul")
    .find((list) => list.className === "tree");
  if (tree === undefined) throw new Error("the tree must be rendered");
  assert.equal(harness.texts(tree).join(" ").split(caveat).length - 1, 1);
});

test("an unresolved range states Unavailable at the root instead of a zero", async () => {
  const snapshot = treeSnapshot([
    agentRow({ id: `subagent-${"8c".repeat(32)}`, agent: "worker" }),
  ]);
  const range = snapshot.current.tree.range;
  if (range === undefined) throw new Error("fixture must carry a tree range");
  range.resolved = null;
  range.totals = {
    totalTokens: 0,
    cost: 0,
    generations: 0,
    tools: 0,
    days: 0,
  };
  const harness = createWebClient({
    responses: [snapshot],
    hash: "#/current/llm?scope=tree&preset=7",
  });
  await harness.start();
  const text = viewText(harness);
  assert.equal(text.includes("Primary session"), true);
  assert.equal(text.includes("$0.00"), false);
  assert.equal(text.includes("0 generations"), false);
  // The root says so itself: a range with no resolved day publishes no figure.
  const sessionMeta = harness
    .element("view")
    .querySelectorAll("div")
    .find((node) => node.className === "tree-meta mono");
  assert.equal(
    sessionMeta?.textContent,
    createTranslator("en")("evidence.unavailable"),
  );
});

test("an unsupported producer is stated as a capability gap, not an empty range", async () => {
  const snapshot = uiSnapshot();
  const view = snapshot.current.tree;
  if (view.report === undefined)
    throw new Error("the fixture must carry a report");
  view.report.agentEvidence = "unsupported";
  const harness = createWebClient({
    responses: [snapshot],
    hash: "#/current/llm?scope=tree&preset=7",
  });
  await harness.start();
  assert.equal(
    viewText(harness).includes(createTranslator("en")("agents.none")),
    true,
  );
  assert.equal(
    viewText(harness).includes(createTranslator("en")("bars.empty")),
    false,
  );
});

test("discloses a native call that failed without a run row", async () => {
  const translator = createTranslator("en");
  const failing = uiSnapshot();
  const failingView = failing.current.tree;
  if (failingView.report === undefined)
    throw new Error("the fixture must carry a report");
  failingView.report.agentActivity = {
    state: "supported",
    calls: 8,
    succeeded: 7,
    failed: 1,
    interrupted: 0,
    tools: [{ name: "subagent", calls: 6 }],
  };
  const harness = createWebClient({
    responses: [failing],
    hash: "#/current/llm?scope=tree&preset=7",
  });
  await harness.start();
  const disclosed = viewText(harness);
  assert.equal(disclosed.includes(translator("panel.agentActivity")), true);
  assert.equal(
    disclosed.includes(translator("agents.unattributedInvocation")),
    true,
  );

  // The same activity with nothing failed or unfinished states its counts
  // without the caveat.
  const settled = uiSnapshot();
  const settledView = settled.current.tree;
  if (settledView.report === undefined)
    throw new Error("the fixture must carry a report");
  settledView.report.agentActivity = {
    state: "supported",
    calls: 7,
    succeeded: 7,
    failed: 0,
    interrupted: 0,
    tools: [],
  };
  const calm = createWebClient({
    responses: [settled],
    hash: "#/current/llm?scope=tree&preset=7",
  });
  await calm.start();
  const calmText = viewText(calm);
  assert.equal(
    calmText.includes(translator("agents.unattributedInvocation")),
    false,
  );
  assert.equal(calmText.includes(translator("agents.activity.note")), true);
});

test("a zero-run range keeps the activity disclosure beside the empty range", async () => {
  const translator = createTranslator("en");
  const snapshot = uiSnapshot();
  const view = snapshot.current.tree;
  if (view.report === undefined || view.range === undefined)
    throw new Error("the fixture must carry a report and a range");
  view.report.agentEvidence = "supported";
  view.report.agentActivity = {
    state: "supported",
    calls: 6,
    succeeded: 5,
    failed: 1,
    interrupted: 0,
    tools: [{ name: "subagent", calls: 5 }],
  };
  view.range.childUsage.runsTotal = 0;
  const harness = createWebClient({
    responses: [snapshot],
    hash: "#/current/llm?scope=tree&preset=7",
  });
  await harness.start();
  const disclosed = viewText(harness);
  // The range holds no run, so the empty state is still stated -- with the
  // native calls beside it rather than instead of it.
  assert.equal(disclosed.includes(translator("bars.empty")), true);
  assert.equal(disclosed.includes(translator("agents.none")), false);
  assert.equal(disclosed.includes(translator("panel.agentActivity")), true);
  assert.equal(
    disclosed.includes(translator("agents.unattributedInvocation")),
    true,
  );
});

test("a failed call with no materialized run is still disclosed", async () => {
  const translator = createTranslator("en");
  const snapshot = uiSnapshot();
  const view = snapshot.current.tree;
  if (view.report === undefined)
    throw new Error("the fixture must carry a report");
  view.report.agentEvidence = "unavailable";
  view.report.agentActivity = {
    state: "supported",
    calls: 1,
    succeeded: 0,
    failed: 1,
    interrupted: 0,
    tools: [{ name: "subagent", calls: 1 }],
  };
  const harness = createWebClient({
    responses: [snapshot],
    hash: "#/current/llm?scope=tree&preset=7",
  });
  await harness.start();
  const disclosed = viewText(harness);
  assert.equal(disclosed.includes(translator("agents.none")), true);
  assert.equal(
    disclosed.includes(translator("agents.unattributedInvocation")),
    true,
  );
});

test("the table keeps ordinary rows: a tree-only filter never hides them", async () => {
  const harness = createWebClient({
    responses: [
      treeSnapshot([
        agentRow({ id: `subagent-${"9a".repeat(32)}`, agent: "scout" }),
        agentRow({
          id: `subagent-${"9b".repeat(32)}`,
          agent: "worker",
          status: "failed",
        }),
      ]),
    ],
    hash: "#/current/llm?scope=tree&preset=7",
  });
  await harness.start();
  const status = harness.element("agent-status");
  status.value = "failed";
  harness.change(status);
  assert.equal(viewText(harness).includes("scout"), false);
  // The status and model selects live in the tree toolbar, so the table -- which
  // offers no such control -- renders the rows the DTO published.
  harness.click(viewButton(harness, "table"));
  assert.equal(viewText(harness).includes("scout"), true);
  assert.equal(viewText(harness).includes("worker"), true);
});

test("the entry scope note explains a scope switch that changes nothing", async () => {
  const snapshot = treeSnapshot([
    agentRow({ id: `subagent-${"4a".repeat(32)}`, agent: "worker" }),
  ]);
  snapshot.current.sameReportProjection = true;
  const harness = createWebClient({
    responses: [snapshot],
    hash: "#/current/llm?scope=tree&preset=7",
  });
  await harness.start();
  assert.equal(
    harness.element("scope-sub").textContent,
    createTranslator("en")("scope.sameReport"),
  );
});

test("a run container and the session root are never rendered as agent rows", async () => {
  const rows = [
    agentRow({
      id: `subagent-${"5a".repeat(32)}`,
      agent: "reviewer",
      parentId: CONTAINER_ID,
      parent: "orchestration-run",
    }),
    agentRow({
      id: `subagent-${"5b".repeat(32)}`,
      agent: "worker",
      parentId: CONTAINER_ID,
      parent: "orchestration-run",
    }),
  ];
  const snapshot = treeSnapshot(rows);
  const harness = createWebClient({
    responses: [snapshot],
    hash: "#/current/llm?scope=tree&preset=7",
  });
  await harness.start();
  // Exactly the DTO's own runs carry an agent identity: the session root and the
  // container add none, and nothing is added to the report the DTO carries.
  const marks = harness
    .element("view")
    .querySelectorAll("span")
    .filter((span) => (span.dataset.entity ?? "").startsWith("agent:"));
  assert.deepEqual(
    marks.map((span) => span.dataset.entity),
    rows.map((row) => `agent:${row.id}`),
  );
  assert.equal(snapshot.current.tree.range?.agents.length, 2);
});

// ---------------------------------------------------------------------------
// The Environment subview: Commands | Sources as route state
// ---------------------------------------------------------------------------

/** The pressed Environment subview, or undefined when neither is pressed. */
function envPanel(harness: Harness): string | undefined {
  return harness
    .element("view")
    .querySelectorAll("button")
    .find(
      (button) =>
        button.dataset.envTab !== undefined &&
        button.attributes["aria-pressed"] === "true",
    )?.dataset.envTab;
}

/** The Environment subview control for one panel. */
function envButton(harness: Harness, panel: string): StubElement {
  const found = harness
    .element("view")
    .querySelectorAll("button")
    .find((button) => button.dataset.envTab === panel);
  if (found === undefined) throw new Error(`no ${panel} control`);
  return found;
}

async function environment(hash: string): Promise<Harness> {
  const harness = createWebClient({ responses: [uiSnapshot()], hash });
  await harness.start();
  return harness;
}

test("a command deep link opens Commands and focuses the command row", async () => {
  const harness = await environment(
    "#/current/environment?scope=tree&entity=command%3Areview",
  );
  // The two controls carry their own copy, never a missing-key placeholder.
  const labels = harness
    .element("view")
    .querySelectorAll("button")
    .filter((button) => button.dataset.envTab !== undefined)
    .map((button) => button.textContent);
  assert.deepEqual(labels, ["Commands", "Sources"]);
  assert.equal(envPanel(harness), "commands");
  assert.equal(harness.activeElement()?.dataset.entity, "command:review");
  assert.equal(
    harness.element("view").querySelectorAll(".entity-focus").length,
    1,
  );
  // The entity chose the subview; the route does not have to state it.
  assert.equal(harness.location.hash.includes("panel="), false);
});

test("a command or source link hrefs the subview its own row lives in", async () => {
  const harness = await environment("#/current/environment?scope=tree");
  // A command is shown by the default subview, so its href names no panel.
  const command = harness
    .element("view")
    .querySelectorAll("a")
    .find((link) => link.dataset.entity === "command:review");
  assert.equal(
    (command as StubElement).attributes.href,
    "#/current/environment?scope=tree&entity=command%3Areview",
  );
  // A source is not, so its href names the one that shows it: opening that link
  // in a new tab must land where the row is visible, not where the reader is now.
  harness.click(envButton(harness, "sources"));
  const source = harness
    .element("view")
    .querySelectorAll("a")
    .find((link) => link.dataset.entity === "source:local");
  assert.equal(
    (source as StubElement).attributes.href,
    "#/current/environment?scope=tree&panel=sources&entity=source%3Alocal",
  );
});

test("a source deep link opens Sources and focuses the source row", async () => {
  const harness = await environment(
    "#/current/environment?scope=tree&entity=source%3Alocal",
  );
  assert.equal(envPanel(harness), "sources");
  assert.equal(harness.activeElement()?.dataset.entity, "source:local");
  assert.equal(
    harness.element("view").querySelectorAll(".entity-focus").length,
    1,
  );
});

test("after a command deep link, Sources is one click away and drops the focus", async () => {
  const harness = await environment(
    "#/current/environment?scope=tree&entity=command%3Areview",
  );
  assert.equal(envPanel(harness), "commands");
  harness.click(envButton(harness, "sources"));
  // The manual switch supersedes the entity's choice, states itself in the
  // route, and clears the entity the Sources panel cannot show.
  assert.equal(envPanel(harness), "sources");
  assert.equal(harness.location.hash.includes("entity="), false);
  assert.equal(harness.location.hash.includes("panel=sources"), true);
  assert.equal(
    harness.element("view").querySelectorAll(".entity-focus").length,
    0,
  );

  // And back again, with no panel pinned by the first choice.
  harness.click(envButton(harness, "commands"));
  assert.equal(envPanel(harness), "commands");
  assert.equal(harness.location.hash, "#/current/environment?scope=tree");
  assert.equal(
    harness.element("view").querySelectorAll(".entity-focus").length,
    0,
  );
});

test("after a source deep link, Commands is one click away and drops the focus", async () => {
  const harness = await environment(
    "#/current/environment?scope=tree&entity=source%3Alocal",
  );
  assert.equal(envPanel(harness), "sources");
  harness.click(envButton(harness, "commands"));
  assert.equal(envPanel(harness), "commands");
  assert.equal(harness.location.hash.includes("entity="), false);
  assert.equal(
    harness.element("view").querySelectorAll(".entity-focus").length,
    0,
  );
  harness.click(envButton(harness, "sources"));
  assert.equal(envPanel(harness), "sources");
});

test("a route naming an incompatible panel and entity is canonicalized", async () => {
  const harness = await environment(
    "#/current/environment?scope=tree&panel=sources&entity=command%3Areview",
  );
  assert.equal(envPanel(harness), "sources");
  assert.equal(
    harness.element("view").querySelectorAll(".entity-focus").length,
    0,
  );
  // The entity the panel cannot show is dropped from the route itself, so a
  // reload cannot bring back a focus the reader never asked for.
  assert.equal(
    harness.location.hash,
    "#/current/environment?scope=tree&panel=sources",
  );

  const other = await environment(
    "#/current/environment?scope=tree&panel=commands&entity=source%3Alocal",
  );
  assert.equal(envPanel(other), "commands");
  assert.equal(other.location.hash, "#/current/environment?scope=tree");
});

test("Back and Forward restore the panel and its own focus", async () => {
  const harness = await environment(
    "#/current/environment?scope=tree&entity=source%3Alocal",
  );
  harness.click(envButton(harness, "commands"));
  assert.equal(envPanel(harness), "commands");

  // Back: the source route returns, and with it the Sources panel and its focus.
  harness.location.hash =
    "#/current/environment?scope=tree&entity=source%3Alocal";
  harness.popstate();
  assert.equal(envPanel(harness), "sources");
  assert.equal(harness.activeElement()?.dataset.entity, "source:local");

  // Forward: the panel the reader chose returns, with the focus it cleared.
  harness.location.hash = "#/current/environment?scope=tree";
  harness.hashchange();
  assert.equal(envPanel(harness), "commands");
  assert.equal(
    harness.element("view").querySelectorAll(".entity-focus").length,
    0,
  );
});

test("the Environment subview is never pinned by a focused entity", async () => {
  const harness = await environment(
    "#/current/environment?scope=tree&entity=command%3Areview",
  );
  // Every manual switch is followed, whichever way it goes.
  for (const panel of ["sources", "commands", "sources", "commands"]) {
    harness.click(envButton(harness, panel));
    assert.equal(envPanel(harness), panel);
    assert.equal(
      harness.element("view").querySelectorAll(".entity-focus").length,
      0,
    );
  }
  // The deep link still works after all of that.
  harness.location.hash =
    "#/current/environment?scope=tree&entity=command%3Areview";
  harness.hashchange();
  assert.equal(envPanel(harness), "commands");
  assert.equal(harness.activeElement()?.dataset.entity, "command:review");
});

test("the chosen Environment subview survives a tab switch", async () => {
  const harness = await environment("#/current/environment?scope=tree");
  harness.click(envButton(harness, "sources"));
  assert.equal(envPanel(harness), "sources");
  // A subview choice travels with the route the way the Agents presentation
  // does, so leaving and returning does not silently reset it.
  harness.click(tabLink(harness, "tools"));
  assert.equal(visibleTabs(harness).includes("tools"), true);
  harness.click(tabLink(harness, "environment"));
  assert.equal(envPanel(harness), "sources");
});

test("the LLM tab separates model usage from agent execution", async () => {
  const harness = createWebClient({
    responses: [
      treeSnapshot([
        agentRow({ id: `subagent-${"d1".repeat(32)}`, agent: "reviewer" }),
      ]),
    ],
    hash: "#/current/llm?scope=tree&preset=7",
  });
  await harness.start();
  const view = harness.element("view");
  const html = harness.texts(view).join(" ");
  const heading = view
    .querySelectorAll("h2")
    .find((node) => node.textContent === "Agent execution");
  if (heading === undefined) throw new Error("the section heading must exist");
  // The heading labels a real section, and the child-run summary and the Agents
  // panel live inside it: a border says the boundary, a rule would not.
  const section = view
    .querySelectorAll("section")
    .find((node) => node.attributes["aria-labelledby"] === heading.id);
  assert.notEqual(section, undefined);
  const inside = harness.texts(section as StubElement).join(" ");
  // The child-run summary and the Agents panel are inside the boundary; the
  // model table above it is not.
  assert.equal(inside.includes("Child runs"), true);
  assert.equal(inside.includes("Agents"), true);
  assert.equal(inside.includes("Model cost"), false);
  assert.equal(inside.indexOf("Child runs") < inside.indexOf("Agents"), true);
  // Model usage stays above the boundary.
  assert.equal(
    html.indexOf("Model cost") < html.indexOf("Agent execution"),
    true,
  );
  assert.equal(view.querySelectorAll("hr").length, 0);
  assert.equal(heading.id.length > 0, true);
});

test("the Tools tab separates its summary from the calls timeline", async () => {
  const harness = createWebClient({
    responses: [uiSnapshot()],
    hash: "#/current/tools?scope=tree&preset=7",
  });
  await harness.start();
  const view = harness.element("view");
  const heading = (node: StubElement): string => node.textContent;
  // The two panels already name their own subjects, so the boundary adds none:
  // an invented heading would say what the cards below it say.
  assert.deepEqual(view.querySelectorAll("h2").map(heading), [
    "Tools summary",
    "Calls timeline",
  ]);
  const boundaries = view
    .querySelectorAll("section")
    .filter((node) => node.className.includes("tab-section"));
  assert.equal(boundaries.length, 1);
  // The boundary holds the calls timeline, and the summary stays above it.
  const inside = harness.texts(boundaries[0] as StubElement).join(" ");
  assert.equal(inside.includes("Calls timeline"), true);
  assert.equal(inside.includes("Tools summary"), false);
  const all = harness.texts(view).join(" ");
  assert.equal(
    all.indexOf("Tools summary") < all.indexOf("Calls timeline"),
    true,
  );
  assert.equal(view.querySelectorAll("hr").length, 0);

  // The summary link narrows the calls list, and the clear control restores it.
  const filter = view
    .querySelectorAll("a")
    .find((anchor) => anchor.dataset.entity === "tool:read");
  if (filter === undefined) throw new Error("the summary row must link");
  harness.click(filter);
  assert.equal(harness.texts(view).join(" ").includes("Filtered by"), true);
  assert.equal(
    harness.location.hash,
    "#/current/tools?scope=tree&preset=7&entity=tool%3Aread",
  );
  harness.click(control(harness, "view", "clearFilter", "true"));
  assert.equal(harness.texts(view).join(" ").includes("Filtered by"), false);
  assert.equal(harness.location.hash, "#/current/tools?scope=tree&preset=7");
});

test("a column Unavailable in every row folds into one footnote, and a hidden table says why", async () => {
  const snapshot = uiSnapshot();
  const view = snapshot.current.tree;
  const range = view.range;
  const report = view.report;
  if (range === undefined || report === undefined) {
    throw new Error("fixture must carry a tree range and report");
  }
  const error = range.errors[0];
  if (error === undefined) throw new Error("fixture must carry an error row");
  range.errors = [
    { ...error, id: "tool:call_1", relatedChildIds: [] },
    { ...error, id: "tool:call_2", relatedChildIds: [] },
  ];
  const errors = createWebClient({
    responses: [snapshot],
    hash: "#/current/errors?scope=tree",
  });
  await errors.start();
  const headers = errors
    .element("view")
    .querySelectorAll("th")
    .map((th) => th.textContent);
  assert.equal(headers.includes(CATALOG["errors.relatedChildren"]), false);
  assert.equal(
    viewText(errors).includes(
      `${CATALOG["errors.relatedChildren"]}: Unavailable for every row`,
    ),
    true,
  );

  // Skills nothing invoked: the default filter hides every row, and the table
  // says so instead of showing bare headers.
  const skill = report.skills.items[0];
  if (skill === undefined) throw new Error("fixture must carry a skill row");
  report.skills = {
    ...report.skills,
    items: [
      { ...skill, name: "alpha", explicitInvocations: 0 },
      { ...skill, name: "beta", explicitInvocations: 0 },
    ],
  };
  const skills = createWebClient({
    responses: [snapshot],
    hash: "#/current/skills?scope=tree",
  });
  await skills.start();
  assert.equal(
    viewText(skills).includes(
      `“${CATALOG["filter.invokedOnly"]}” hides all 2 rows. Turn it off to see them.`,
    ),
    true,
  );
});

test("a ledger past 100 rows builds no rows until opened, and keeps focus on its control", async () => {
  const snapshot = uiSnapshot();
  const range = snapshot.current.tree.range;
  if (range === undefined) throw new Error("fixture must carry a tree range");
  const item = range.ledger[0];
  if (item === undefined) throw new Error("fixture must carry a ledger row");
  range.ledger = Array.from({ length: 101 }, (_, index) => ({
    ...item,
    id: `ledger-row-${index}`,
  }));
  const harness = createWebClient({
    responses: [snapshot],
    hash: "#/current/ledger?scope=tree",
  });
  await harness.start();
  const view = harness.element("view");
  const control = (): StubElement | undefined =>
    view
      .querySelectorAll("button")
      .find((button) => button.dataset.disclose === "ledgerOpen");
  assert.equal(view.querySelectorAll("tbody").length, 0);
  assert.equal(control()?.textContent, "Show all 101 rows");
  assert.equal(control()?.attributes["aria-expanded"], "false");

  const show = control() as StubElement;
  show.focus();
  harness.click(show);
  // 101 body rows plus the header row.
  assert.equal(view.querySelectorAll("tr").length, 102);
  assert.equal(control()?.textContent, CATALOG["table.hideRows"]);
  assert.equal(control()?.attributes["aria-expanded"], "true");
  assert.equal(harness.activeElement()?.dataset.disclose, "ledgerOpen");

  harness.click(control() as StubElement);
  assert.equal(view.querySelectorAll("tbody").length, 0);
});

test("a live resync reads the new revision over HTTP and resubscribes at its ETag", async () => {
  const harness = createWebClient({
    hash: `#token=${TOKEN}`,
    responses: [uiSnapshot(), uiSnapshot()],
    etags: [ETAG_1, ETAG_2],
  });
  await harness.start();
  harness.openSocket();
  harness.receiveSocket({ type: "ready", etag: ETAG_1 });
  harness.receiveSocket({ type: "resync", etag: ETAG_2 });
  assert.equal(
    harness.fetchRequests().filter(({ url }) => url === "/api/v1/ui").length,
    2,
  );
  await settle();
  // The old channel is retired and a new one subscribes at the fresh ETag,
  // so a too-large revision never becomes a reconnect loop.
  assert.equal(harness.socketCount(), 2);
  harness.openSocket(1);
  assert.equal(
    JSON.parse(harness.socketMessages().at(-1) ?? "null").etag,
    ETAG_2,
  );
});

test("a ledger opened by its own search stays open when the search is cleared, and Hide works only then", async () => {
  const snapshot = uiSnapshot();
  const range = snapshot.current.tree.range;
  if (range === undefined) throw new Error("fixture must carry a tree range");
  const item = range.ledger[0];
  if (item === undefined) throw new Error("fixture must carry a ledger row");
  range.ledger = Array.from({ length: 101 }, (_, index) => ({
    ...item,
    id: `ledger-row-${index}`,
  }));
  const harness = createWebClient({
    responses: [snapshot],
    hash: "#/current/ledger?scope=tree",
  });
  await harness.start();
  const view = harness.element("view");
  const control = (): StubElement | undefined =>
    view
      .querySelectorAll("button")
      .find((button) => button.dataset.disclose === "ledgerOpen");
  harness.click(control() as StubElement);

  // Searching forces the table open, so Hide is not offered.
  const search = harness.element("search");
  search.value = "ledger-row-1";
  harness.input(search);
  assert.equal(control(), undefined);
  // Clearing the search keeps the table and its search box.
  const cleared = harness.element("search");
  cleared.value = "";
  harness.input(cleared);
  assert.notEqual(view.querySelectorAll("input").length, 0);
  assert.equal(view.querySelectorAll("tr").length, 102);
  assert.equal(control()?.textContent, CATALOG["table.hideRows"]);
  harness.click(control() as StubElement);
  assert.equal(view.querySelectorAll("tbody").length, 0);
});

test("the Tools search never opens or closes the calls timeline", async () => {
  const snapshot = uiSnapshot();
  const range = snapshot.current.tree.range;
  if (range === undefined) throw new Error("fixture must carry a tree range");
  const call = range.toolCalls[0];
  if (call === undefined) throw new Error("fixture must carry a tool call");
  range.toolCalls = Array.from({ length: 101 }, () => ({ ...call }));
  const harness = createWebClient({
    responses: [snapshot],
    hash: "#/current/tools?scope=tree",
  });
  await harness.start();
  const callsControl = (): StubElement | undefined =>
    harness
      .element("view")
      .querySelectorAll("button")
      .find((button) => button.dataset.disclose === "callsOpen");
  assert.equal(callsControl()?.textContent, "Show all 101 rows");
  const search = harness.element("search");
  search.value = "zzz";
  harness.input(search);
  assert.equal(callsControl()?.textContent, "Show all 101 rows");
});
