import type { Metadata } from "next";
import type { ReactNode } from "react";
import { Footer } from "../components/footer";
import { SiteHeader } from "../components/site-header";
import { REPO_URL } from "@/lib/site";
import { readReleases, releaseId, type Inline, type ListItem, type Release } from "@/lib/changelog";

export const metadata: Metadata = {
  title: "Changelog",
  description:
    "What changed in each OpenEZ release: new features, fixes, security changes, and the steps to take after upgrading.",
  alternates: { canonical: "/changelog" },
};

// Prerendered at build time, though the root layout reads request headers: CHANGELOG.md is read
// only during the build, and a new release reaches the site with the next deploy.
export const dynamic = "force-static";

const releases = readReleases();

function formatDate(date: string): string {
  return new Date(`${date}T00:00:00Z`).toLocaleDateString("en-US", {
    year: "numeric",
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });
}

function InlineText({ nodes }: { nodes: Inline[] }) {
  return (
    <>
      {nodes.map((node, index) => {
        switch (node.kind) {
          case "text":
            return node.text;
          case "code":
            return (
              <code
                key={index}
                className="rounded bg-muted/60 px-1 py-0.5 font-mono text-[0.85em] text-foreground"
              >
                {node.text}
              </code>
            );
          case "strong":
            return (
              <strong key={index} className="font-semibold text-foreground">
                <InlineText nodes={node.children} />
              </strong>
            );
          case "link":
            return (
              <a
                key={index}
                href={node.href}
                target="_blank"
                rel="noopener noreferrer"
                className="text-primary underline-offset-4 hover:underline"
              >
                <InlineText nodes={node.children} />
              </a>
            );
        }
      })}
    </>
  );
}

function ItemList({ items, nested = false }: { items: ListItem[]; nested?: boolean }) {
  return (
    <ul className={`list-disc space-y-2 pl-5 marker:text-primary ${nested ? "mt-2" : "max-w-3xl"}`}>
      {items.map((item, index) => (
        <li key={index}>
          <InlineText nodes={item.content} />
          {item.children.length > 0 && <ItemList items={item.children} nested />}
        </li>
      ))}
    </ul>
  );
}

function ReleaseBody({ release }: { release: Release }) {
  const content: ReactNode[] = release.blocks.map((block, index) => {
    switch (block.kind) {
      case "heading":
        return (
          <h3
            key={index}
            className="pt-2 font-mono text-xs uppercase tracking-widest text-accent-foreground"
          >
            {block.text}
          </h3>
        );
      case "paragraph":
        return (
          <p key={index} className="max-w-3xl">
            <InlineText nodes={block.content} />
          </p>
        );
      case "list":
        return <ItemList key={index} items={block.items} />;
    }
  });
  return <div className="space-y-4 text-base leading-relaxed text-body">{content}</div>;
}

export default function ChangelogPage() {
  return (
    <div className="min-h-svh overflow-x-clip bg-background text-foreground dot-grid">
      <SiteHeader />

      <main className="mx-auto max-w-6xl px-6 pb-24 pt-28">
        <header className="mb-14 max-w-2xl">
          <p className="mb-3 font-mono text-xs uppercase tracking-widest text-accent-foreground">
            Releases
          </p>
          <h1 className="text-balance text-4xl font-black tracking-tight sm:text-5xl">Changelog</h1>
          <p className="mt-4 text-pretty leading-relaxed text-body">
            What changed in each release, newest first. When a release asks you to run a command
            after upgrading, such as{" "}
            <code className="font-mono text-foreground">openez reindex</code>, it says so at the top
            of that release. Downloads are on{" "}
            <a
              className="text-primary underline-offset-4 hover:underline"
              href={`${REPO_URL}/releases`}
              target="_blank"
              rel="noopener noreferrer"
            >
              GitHub Releases
            </a>
            .
          </p>
        </header>

        {releases.length === 0 ? (
          <p className="text-body">
            The changelog is not available in this build. Read it on{" "}
            <a
              className="text-primary underline-offset-4 hover:underline"
              href={`${REPO_URL}/blob/main/CHANGELOG.md`}
              target="_blank"
              rel="noopener noreferrer"
            >
              GitHub
            </a>
            .
          </p>
        ) : (
          <div className="lg:grid lg:grid-cols-[10rem_minmax(0,1fr)] lg:gap-14">
            <nav aria-label="Versions" className="hidden lg:block">
              <ul className="sticky top-20 max-h-[calc(100svh-6rem)] space-y-1.5 overflow-y-auto pb-6 font-mono text-xs text-muted-foreground">
                {releases.map((release) => (
                  <li key={release.version}>
                    <a className="nav-link" href={`#${releaseId(release.version)}`}>
                      {release.version}
                    </a>
                  </li>
                ))}
              </ul>
            </nav>

            <div className="min-w-0 space-y-16">
              {releases.map((release) => (
                <section
                  key={release.version}
                  id={releaseId(release.version)}
                  aria-labelledby={`${releaseId(release.version)}-title`}
                  className="scroll-mt-20"
                >
                  <div className="mb-5 flex flex-wrap items-baseline gap-x-4 gap-y-1 border-b border-border pb-3">
                    <h2
                      id={`${releaseId(release.version)}-title`}
                      className="text-2xl font-black tracking-tight"
                    >
                      {release.version}
                    </h2>
                    {release.date && (
                      <time
                        dateTime={release.date}
                        className="font-mono text-xs text-muted-foreground"
                      >
                        {formatDate(release.date)}
                      </time>
                    )}
                    {release.compareUrl && (
                      <a
                        className="nav-link font-mono text-xs text-muted-foreground sm:ml-auto"
                        href={release.compareUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        Compare
                        <span className="sr-only">
                          {" "}
                          {release.version} with the previous release
                        </span>{" "}
                        ↗
                      </a>
                    )}
                  </div>
                  <ReleaseBody release={release} />
                </section>
              ))}
            </div>
          </div>
        )}
      </main>

      <Footer />
    </div>
  );
}
