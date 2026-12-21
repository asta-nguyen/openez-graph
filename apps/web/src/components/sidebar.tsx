import { Link, useMatchRoute } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  LayoutDashboard,
  FolderKanban,
  Settings,
  FileText,
  ScrollText,
  Gauge,
  History,
  Brain,
  ArrowUpCircle,
} from "lucide-react";
import {
  dashboardQueryOptions,
  documentsQueryOptions,
  memoriesQueryOptions,
  settingsEnvQueryOptions,
  updateNoticeQueryOptions,
  workspacesQueryOptions,
} from "../lib/queries";
import { PAGE_SIZE } from "../lib/pagination";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarSeparator,
  SidebarTrigger,
  useSidebar,
} from "@openez-graph/ui";
import { ThemeToggle } from "./theme-toggle";

const mainNav = [
  {
    href: "/",
    label: "Overview",
    icon: LayoutDashboard,
    query: dashboardQueryOptions,
  },
  {
    href: "/workspaces",
    label: "Workspaces",
    icon: FolderKanban,
    query: workspacesQueryOptions,
  },
  {
    href: "/benchmark",
    label: "Benchmark",
    icon: Gauge,
  },
];

const debugNav = [
  { href: "/query", label: "Query", icon: ScrollText },
  {
    href: "/documents",
    label: "Documents",
    icon: FileText,
    query: () => documentsQueryOptions(1, PAGE_SIZE),
  },
  {
    href: "/memories",
    label: "Memories",
    icon: Brain,
    query: () => memoriesQueryOptions(1, PAGE_SIZE),
  },
];

const secondaryNav = [
  {
    href: "/changelog",
    label: "Changelog",
    icon: History,
  },
  {
    href: "/settings",
    label: "Settings",
    icon: Settings,
    query: settingsEnvQueryOptions,
  },
];

function NavLink({
  href,
  label,
  icon: Icon,
  query,
}: {
  href: string;
  label: string;
  icon: React.ComponentType<{ className?: string }>;
  query?: any;
}) {
  const queryClient = useQueryClient();
  const match = useMatchRoute();
  const { isMobile, setOpenMobile } = useSidebar();
  const isActive = match({ to: href, fuzzy: href !== "/" });

  const handleMouseEnter = () => {
    if (!query) return;
    const options = typeof query === "function" ? query() : query;
    queryClient.prefetchQuery(options);
  };

  return (
    <SidebarMenuItem>
      <SidebarMenuButton asChild isActive={!!isActive} tooltip={label}>
        <Link
          to={href}
          onMouseEnter={handleMouseEnter}
          // On a narrow window the sidebar is a drawer over the page: close it once a page is picked.
          onClick={() => {
            if (isMobile) setOpenMobile(false);
          }}
        >
          <Icon className="h-4 w-4" />
          <span>{label}</span>
        </Link>
      </SidebarMenuButton>
    </SidebarMenuItem>
  );
}

/** One line when a newer openez is out; updating stays a command the user runs. */
function UpdateNoticeLine() {
  const { data: notice } = useQuery(updateNoticeQueryOptions);
  if (!notice) return null;
  return (
    <div
      role="status"
      className="mx-2 mb-1 flex items-start gap-2 rounded-md border border-border px-2 py-1.5 text-xs group-data-[collapsible=icon]:hidden"
    >
      <ArrowUpCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
      <p>
        openez {notice.latest} is available (you have {notice.current}). Update:{" "}
        <code className="font-mono">{notice.command}</code>
      </p>
    </div>
  );
}

/**
 * On a narrow window (under 768px) the sidebar turns into a drawer that starts closed, and the
 * button that toggles it sits inside the sidebar. This bar keeps a button that opens it, so the
 * pages (and the new-version line in the sidebar footer) stay reachable.
 */
export function MobileNavBar() {
  return (
    <header className="flex h-12 shrink-0 items-center gap-2 border-b border-border bg-background px-3 md:hidden">
      <SidebarTrigger />
      <Link to="/" className="flex items-center gap-2">
        <img src="/logo.png" alt="" className="h-6 w-6 rounded" />
        <span
          className="text-sm font-black tracking-tight"
          style={{ fontFamily: "'Archivo Black', sans-serif" }}
        >
          OPEN<span className="text-accent-foreground">EZ</span>
        </span>
      </Link>
      <div className="ml-auto">
        <ThemeToggle />
      </div>
    </header>
  );
}

export function AppSidebar() {
  return (
    <Sidebar collapsible="icon">
      <SidebarHeader>
        <SidebarMenu>
          <SidebarMenuItem>
            <div className="flex items-center gap-1 group-data-[collapsible=icon]:flex-col group-data-[collapsible=icon]:items-center">
              <SidebarMenuButton asChild size="lg" tooltip="OpenEZ Graph">
                <Link to="/" className="flex items-center gap-3">
                  <img src="/logo.png" alt="OpenEZ Graph" className="h-8 w-8 rounded-lg" />
                  <div className="flex flex-col gap-0 group-data-[collapsible=icon]:hidden">
                    <span
                      className="text-sm font-black tracking-tight"
                      style={{ fontFamily: "'Archivo Black', sans-serif" }}
                    >
                      OPEN<span className="text-accent-foreground">EZ</span>
                    </span>
                  </div>
                </Link>
              </SidebarMenuButton>
              <SidebarTrigger />
              <ThemeToggle />
            </div>
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarHeader>

      <SidebarContent>
        <SidebarGroup>
          <SidebarGroupLabel>Navigation</SidebarGroupLabel>
          <SidebarGroupContent>
            <SidebarMenu>
              {mainNav.map((item) => (
                <NavLink key={item.href} {...item} />
              ))}
            </SidebarMenu>
          </SidebarGroupContent>
        </SidebarGroup>

        <SidebarSeparator />

        <SidebarGroup>
          <SidebarGroupLabel>Debug</SidebarGroupLabel>
          <SidebarGroupContent>
            <SidebarMenu>
              {debugNav.map((item) => (
                <NavLink key={item.href} {...item} />
              ))}
            </SidebarMenu>
          </SidebarGroupContent>
        </SidebarGroup>

        <SidebarSeparator />

        <SidebarGroup>
          <SidebarGroupContent>
            <SidebarMenu>
              {secondaryNav.map((item) => (
                <NavLink key={item.href} {...item} />
              ))}
            </SidebarMenu>
          </SidebarGroupContent>
        </SidebarGroup>
      </SidebarContent>

      <SidebarFooter>
        <UpdateNoticeLine />
        <div className="px-3 py-2 group-data-[collapsible=icon]:hidden">
          <p className="text-xs text-muted-foreground">
            Workspace config, retrieval debugging, graph inspection.
          </p>
        </div>
      </SidebarFooter>
    </Sidebar>
  );
}
