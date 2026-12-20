import {
  Activity,
  ChevronLeft,
  ChevronRight,
  FileJson,
  FolderSearch,
  ListChecks,
  ListOrdered,
} from "lucide-react";
import { type ComponentType, memo, StrictMode, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import { keyIfDefined } from "../../../src/meta/optional-key.ts";
import { countBy } from "../../../src/meta/tally.ts";
import { Picker } from "./components/picker.tsx";
import { Badge, Callout, IssueCallout, NoSignal, Section } from "./components/primitives.tsx";
import { type Column, Table } from "./components/table.tsx";
import { detailsOf, type Live, useCampaign, useCampaigns, useLog, useWaited } from "./live.ts";
import type {
  CampaignList,
  CampaignReading,
  CampaignRow,
  Issue,
  Tier,
  TimelineGroup,
  TimelineRow,
} from "./models.ts";
import { useMountEffect } from "./mount.ts";
import {
  changedRoute,
  kept,
  type Navigation,
  type Pane,
  type PaneProps,
  type Route,
  searchOf,
  useKept,
  useRoute,
} from "./route.ts";
import { outcomeLabel, tallyText } from "./views/campaign-data.ts";
import { CampaignPane } from "./views/campaign.tsx";
import { AnswerIssues, enter, Pending } from "./views/drill.tsx";
import { duration, standing, time } from "./views/format.ts";
import { Inspector } from "./views/inspector.tsx";
import { MovesPane } from "./views/moves.tsx";
import { TasksPane } from "./views/tasks.tsx";
import "@fontsource/electrolize/400.css";
import "@fontsource-variable/manrope";
import "@fontsource-variable/newsreader";
import "@fontsource-variable/newsreader/wght-italic.css";
import "@fontsource-variable/space-grotesk";
import "./styles.css";
import "./observatory.css";
import "./campaign.css";
import "./panes.css";

const GROUPS: ReadonlyMap<string, string> = new Map<TimelineGroup, string>([
  ["campaign", "Campaign"],
  ["session", "Sessions and comparisons"],
  ["solve", "Solves"],
  ["task", "Tasks"],
  ["harness", "Harnesses"],
  ["wait", "Waits"],
]);

function opener(row: TimelineRow, reading: CampaignReading, navigation: Navigation): (() => void) | null {
  const move = reading.moves.findLast(
    ({ index, id }) =>
      index === row.index || (row.group === "campaign" && id === row.session && index < row.index),
  );
  if (move !== undefined) return () => navigation.push({ pane: "moves", move: move.index, solve: null });
  const { solve, task } = row;
  if (row.group === "solve" && solve !== null) {
    return () => enter(navigation, { pane: "moves", move: null, solve });
  }
  if (row.group === "task" && task !== null) {
    return () => navigation.push({ pane: "tasks", task, solve: null });
  }
  return null;
}

function columnsOf(
  reading: CampaignReading,
  navigation: Navigation,
  tier: Tier,
): readonly Column<TimelineRow>[] {
  const raw: Column<TimelineRow> = {
    id: "event",
    head: "Event",
    numeric: true,
    sort: (row) => row.index,
    cell: (row) => (
      <button
        type="button"
        className="ana-row-select"
        data-row={row.index}
        title="Open the raw event"
        onClick={() => navigation.push({ event: row.index, file: null, diff: null })}
      >
        #{row.index}
      </button>
    ),
  };
  return [
    ...(tier === "exam" ? [raw] : []),
    {
      id: "at",
      head: "At",
      sort: (row) => row.index,
      cell: (row) => <span className="ana-num">{time(row.at)}</span>,
    },
    {
      id: "what",
      head: "What happened",
      className: "ana-log-what",
      choice: (row) => row.group,
      chooser: "Kind",
      words: (group) => GROUPS.get(group) ?? group,
      cell: (row) => {
        const open = opener(row, reading, navigation);
        return open === null ? (
          row.what
        ) : (
          <button type="button" className="ana-row-select" onClick={open}>
            {row.what}
          </button>
        );
      },
    },
    {
      id: "session",
      head: "Session",
      className: "ana-mono",
      sort: (row) => row.session,
      choice: (row) => row.session ?? "",
      words: (session) => (session === "" ? "No session" : session),
      cell: (row) => row.session ?? "",
    },
    {
      id: "ran",
      head: "Ran",
      numeric: true,
      sort: (row) => (row.until === null ? null : Date.parse(row.until) - Date.parse(row.at)),
      cell: (row) => (row.until === null ? "" : duration(row.at, row.until)),
    },
  ];
}

function LogPane({ reading, navigation }: PaneProps): React.JSX.Element {
  const live = useLog(detailsOf(reading));
  return (
    <Section title="Log">
      {live.data === null ? (
        <Pending live={live} what="the log" />
      ) : (
        <>
          {live.current || live.error === null ? null : (
            <Callout tone="bad">
              <strong>The log could not be read again</strong>
              <p>{live.error}</p>
            </Callout>
          )}
          <AnswerIssues answer={live.data} />
          <div className="ana-dense ana-log">
            <Table
              label="lines"
              rows={live.data.rows}
              columns={columnsOf(reading, navigation, live.data.tier)}
              rowKey={(row) => String(row.index)}
              search={(row) => `${row.what} ${row.session ?? ""} ${row.solve ?? ""} ${row.task ?? ""}`}
              placeholder={`Search ${String(live.data.events)} events by what happened, session, solve or task`}
              selected={(row) => row.index === navigation.route.event}
              sorted={[{ id: "at", desc: true }]}
            />
          </div>
        </>
      )}
    </Section>
  );
}

interface RouteTarget {
  readonly project: string | null;
  readonly campaign: string | null;
  readonly navigation: Navigation;
}

function canonicalRouteSearch({ project, campaign, navigation }: RouteTarget): string | null {
  const canonical = searchOf(changedRoute(navigation.route, { project, campaign }));
  const now = "location" in globalThis ? globalThis.location.search : canonical;
  return canonical === now ? null : `${now} ${canonical}`;
}

function SyncRouteUrl({ project, campaign, navigation }: RouteTarget): null {
  useMountEffect(() => navigation.replace({ project, campaign }));
  return null;
}

function AnabasisMark({ className }: { className?: string }): React.JSX.Element {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2.4}
      aria-hidden="true"
      className={className}
    >
      <path d="M3 21 H9 V15 H15 V9 H21 V3 H13" />
    </svg>
  );
}

function AnabasisWordmark({ className }: { className?: string }): React.JSX.Element {
  return (
    <svg
      viewBox="0 0 114 18"
      fill="none"
      stroke="currentColor"
      strokeWidth={2.2}
      aria-hidden="true"
      className={className}
    >
      <path d="M1 17 V1 H11 V17 M1 10 H11" />
      <path transform="translate(15 0)" d="M1 17 V1 M11 1 V17 M1 1 H3 V4 H5 V8 H7 V12 H9 V15 H11 V17" />
      <path transform="translate(30 0)" d="M1 17 V1 H11 V17 M1 10 H11" />
      <path transform="translate(45 0)" d="M11 1 H1 V17 H11 V7 H1 M11 1 V7" />
      <path transform="translate(60 0)" d="M1 17 V1 H11 V17 M1 10 H11" />
      <path transform="translate(75 0)" d="M11 1 H4 V4 H1 V9 H11 V14 H8 V17 H1" />
      <path transform="translate(88 0)" d="M3 1 H9 M6 1 V17 M3 17 H9" />
      <path transform="translate(101 0)" d="M11 1 H4 V4 H1 V9 H11 V14 H8 V17 H1" />
    </svg>
  );
}

const NAV: readonly { readonly id: Pane; readonly label: string; readonly icon: typeof Activity }[] = [
  { id: "campaign", label: "Campaign", icon: Activity },
  { id: "moves", label: "Timeline", icon: ListOrdered },
  { id: "tasks", label: "Tasks", icon: ListChecks },
  { id: "log", label: "Log", icon: FileJson },
];

function shortName(row: CampaignRow): string {
  const prefix = `${row.project}-`;
  return row.name.startsWith(prefix) && row.name.length > prefix.length
    ? row.name.slice(prefix.length)
    : row.name;
}

function groupsOf(campaigns: readonly CampaignRow[], now: number) {
  const repeated = countBy(campaigns, (row) => row.name);
  const projects = [...new Set(campaigns.map((row) => row.project))];
  return projects.map((project) => {
    const rows = campaigns.filter((row) => row.project === project);
    const ordered = [
      ...rows.filter((row) => row.status === "running"),
      ...rows.filter((row) => row.status !== "running"),
    ];
    return {
      key: project,
      label: project,
      options: ordered.map((row) => {
        const last = row.lastReading;
        const reading =
          last === null ? null : `${last.id} ${outcomeLabel(last.reading)} ${tallyText(last.tally)}`;
        const notes = [reading, (repeated[row.name] ?? 0) > 1 ? row.tree : null].filter(
          (note) => note !== null,
        );
        return {
          value: row.key,
          label: shortName(row),
          detail: standing(row, now),
          ...keyIfDefined("note", notes.length > 0 ? notes.join(" · ") : undefined),
        };
      }),
    };
  });
}

function ProjectSidebar({
  campaigns,
  campaign,
  onCampaign,
  pane,
  onPane,
  collapsed,
  onCollapse,
}: {
  campaigns: readonly CampaignRow[] | null;
  campaign: string | null;
  onCampaign: (key: string) => void;
  pane: Pane;
  onPane: (pane: Pane) => void;
  collapsed: boolean;
  onCollapse: () => void;
}): React.JSX.Element {
  const groups = useMemo(() => groupsOf(campaigns ?? [], Date.now()), [campaigns]);
  const current = campaigns?.find((row) => row.key === campaign);
  const shown = useMemo(
    () => (current === undefined ? undefined : { label: current.name, detail: current.project }),
    [current],
  );
  return (
    <aside className={`ana-sidebar ${collapsed ? "is-collapsed" : ""}`}>
      <div className="ana-sidebar-header">
        <button
          type="button"
          className="ana-brand"
          onClick={onCollapse}
          title="Toggle sidebar"
          aria-expanded={!collapsed}
        >
          <AnabasisMark className="ana-brand-mark" />
          <span className="ana-brand-word">
            <AnabasisWordmark />
          </span>
        </button>
        <Picker
          label="Campaign"
          value={campaign}
          groups={groups}
          onChange={onCampaign}
          placeholder={campaigns === null ? "Reading campaigns" : "No campaigns"}
          filtered
          icon={FolderSearch}
          {...keyIfDefined("shown", shown)}
        />
      </div>
      <nav className="ana-sidebar-nav" aria-label="Campaign panes">
        {NAV.map((item) => (
          <button
            type="button"
            key={item.id}
            className={`ana-nav-item ${pane === item.id ? "is-active" : ""}`}
            onClick={() => onPane(item.id)}
            aria-current={pane === item.id ? "page" : undefined}
            title={item.label}
          >
            <item.icon />
            <span className="ana-nav-label">{item.label}</span>
          </button>
        ))}
      </nav>
      <div className="ana-sidebar-footer">
        <button
          type="button"
          className="ana-collapse-button"
          onClick={onCollapse}
          aria-label={collapsed ? "Open" : "Collapse"}
          aria-expanded={!collapsed}
          title={collapsed ? "Open the sidebar" : "Collapse the sidebar"}
        >
          {collapsed ? <ChevronRight /> : <ChevronLeft />}
          <span>{collapsed ? "Open" : "Collapse"}</span>
        </button>
      </div>
    </aside>
  );
}

interface Selection {
  readonly project: string | null;
  readonly campaign: string | null;
}

interface Drawn {
  readonly reading: CampaignReading;
  readonly navigation: Navigation;
}

const DISMISSED = "ana.dismissed";

const PANES: Readonly<Record<Pane, ComponentType<PaneProps>>> = {
  campaign: CampaignPane,
  moves: MovesPane,
  tasks: TasksPane,
  log: LogPane,
};

const TIER_LABEL = { default: "default tier", exam: "exam side" } as const;

function selectionOf(list: CampaignList | null, route: Route): Selection {
  if (list === null) return { project: route.project, campaign: route.campaign };
  const rows = list.campaigns;
  const named = rows.find((row) => row.key === route.campaign);
  const chosen = named ?? rows.find((row) => row.project === route.project) ?? rows[0];
  return { project: chosen?.project ?? null, campaign: chosen?.key ?? null };
}

function Issues({ issues }: { issues: readonly Issue[] }) {
  const [dismissed, setDismissed] = useState(() => new Set((kept(DISMISSED, null) ?? "").split("\n")));
  return issues.flatMap((issue) => {
    const said = `${issue.source}: ${issue.message}`;
    if (dismissed.has(said)) return [];
    const dismiss = () => {
      const next = new Set(dismissed).add(said);
      kept(DISMISSED, [...next].filter(Boolean).join("\n"));
      setDismissed(next);
    };
    return [<IssueCallout key={said} issue={issue} onDismiss={dismiss} />];
  });
}

const CampaignView = memo(function CampaignView({
  reading,
  navigation,
}: {
  reading: CampaignReading;
  navigation: Navigation;
}) {
  const Selected = PANES[navigation.route.pane];
  return (
    <>
      <div className="ana-record-meta">
        <Badge tone={reading.tier === "exam" ? "warn" : "neutral"}>{TIER_LABEL[reading.tier]}</Badge>
        <span>{reading.row.tree}</span>
      </div>
      <Issues issues={reading.issues} />
      <Selected key={reading.row.key} reading={reading} navigation={navigation} />
    </>
  );
});

function Page({
  navigation,
  campaigns,
  reading,
}: {
  navigation: Navigation;
  campaigns: Live<CampaignList>;
  reading: Live<CampaignReading>;
}) {
  const fresh = reading.current ? reading.data : null;
  const [drawn, setDrawn] = useState<Drawn | null>(null);
  if (fresh !== null && (drawn?.reading !== fresh || drawn.navigation !== navigation)) {
    setDrawn({ reading: fresh, navigation });
  }
  const pending = fresh === null && reading.error === null;
  const keeping = pending && drawn !== null;
  const waited = useWaited(keeping ? "campaign" : null);
  if (campaigns.refused === "token" || campaigns.refused === "host") {
    return (
      <NoSignal title="The server refused this page" tone="bad">
        Open the address the server printed at its start: it carries the token every request needs.
      </NoSignal>
    );
  }
  if (fresh !== null) return <CampaignView reading={fresh} navigation={navigation} />;
  if (campaigns.data === null && (navigation.route.campaign === null || campaigns.error !== null)) {
    return (
      <NoSignal title={campaigns.error === null ? "Reading the campaigns" : "No campaigns read"}>
        {campaigns.error ?? "The list of campaigns is loading"}
      </NoSignal>
    );
  }
  if (keeping && !waited) {
    return (
      <div className="ana-pending" inert aria-busy="true">
        <CampaignView reading={drawn.reading} navigation={drawn.navigation} />
      </div>
    );
  }
  return (
    <NoSignal title={reading.error === null ? "Reading the campaign" : "The campaign could not be read"}>
      {reading.error ?? "The selected campaign is loading"}
    </NoSignal>
  );
}

function Shell({
  navigation,
  campaigns,
  reading,
}: {
  navigation: Navigation;
  campaigns: Live<CampaignList>;
  reading: Live<CampaignReading>;
}): React.JSX.Element {
  const [collapsed, setCollapsed] = useKept("sidebar.collapsed", false, "every-view");
  const { route, push } = navigation;
  const selection = selectionOf(campaigns.data, route);
  const target = { project: selection.project, campaign: selection.campaign, navigation };
  const routeSyncKey = campaigns.data === null ? null : canonicalRouteSearch(target);
  const routeSync = routeSyncKey === null ? null : <SyncRouteUrl key={routeSyncKey} {...target} />;

  if (campaigns.data?.campaigns.length === 0) {
    return (
      <main className="ana-empty-workspace">
        {routeSync}
        <AnabasisMark className="ana-brand-mark" />
        <h1>No campaigns found</h1>
        <p>No worktree of this repository holds a campaign log under .ana/d2.</p>
        <Issues issues={campaigns.data.issues} />
      </main>
    );
  }
  const error = reading.error ?? campaigns.error;
  const shown = reading.current ? reading.data : null;
  const inspecting = (route.harness !== null && (route.file ?? route.diff) !== null) || route.event !== null;
  return (
    <div className={`ana-shell ${collapsed ? "is-collapsed" : ""} ${inspecting ? "has-inspector" : ""}`}>
      {routeSync}
      <a className="ana-skip-link" href="#main">
        Skip to the campaign
      </a>
      <ProjectSidebar
        campaigns={campaigns.data?.campaigns ?? (campaigns.error === null ? null : [])}
        campaign={selection.campaign}
        onCampaign={(campaign) => push({ campaign })}
        pane={route.pane}
        onPane={(pane) => push({ pane })}
        collapsed={collapsed}
        onCollapse={() => setCollapsed((value) => !value)}
      />
      <main className="ana-main" id="main">
        <div className="ana-page">
          {error === null || shown === null ? null : (
            <Callout tone="bad">
              <strong>Refresh failed</strong>
              <p>{error}</p>
            </Callout>
          )}
          {campaigns.data === null ? null : <Issues issues={campaigns.data.issues} />}
          <Page navigation={navigation} campaigns={campaigns} reading={reading} />
        </div>
      </main>
      <Inspector key={selection.campaign ?? ""} navigation={navigation} reading={shown} />
    </div>
  );
}

const SCROLLED = "ana.scroll";
try {
  const [search, y] = (globalThis.sessionStorage.getItem(SCROLLED) ?? "").split("\n");
  const until = performance.now() + 2000;
  const back = () => {
    if (
      document.scrollingElement !== null &&
      document.scrollingElement.scrollHeight >= Number(y) + innerHeight
    ) {
      window.scrollTo(0, Number(y));
    } else if (performance.now() < until) requestAnimationFrame(back);
  };
  if (search === globalThis.location.search && Number(y) > 0) requestAnimationFrame(back);
  window.addEventListener("pagehide", () => {
    globalThis.sessionStorage.setItem(
      SCROLLED,
      `${globalThis.location.search}\n${String(globalThis.scrollY)}`,
    );
  });
} catch {
  // Closed storage keeps no position, and the page opens at its top.
}

function App() {
  const navigation = useRoute();
  const campaigns = useCampaigns();
  const { campaign: key } = selectionOf(campaigns.data, navigation.route);
  const reading = useCampaign(key);
  return <Shell navigation={navigation} campaigns={campaigns} reading={reading} />;
}

const root = document.querySelector("#root");
if (root === null) throw new Error("observatory root element is missing");
createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
