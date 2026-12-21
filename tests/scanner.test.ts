import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { describe, expect, it } from "bun:test";

import {
  detectTranslatedDocs,
  ensureOpenezIgnore,
  scanWorkspaceFiles,
} from "../packages/indexer/src/scanner";
import { rmTempDir } from "./helpers/temp-cleanup";

describe("ensureOpenezIgnore", () => {
  it("creates a default .openezignore once and never overwrites it", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "openez-ignore-"));
    try {
      const file = path.join(root, ".openezignore");
      expect(ensureOpenezIgnore(root)).toBe(true);
      expect(fs.readFileSync(file, "utf8")).toContain("*.min.js");

      fs.writeFileSync(file, "custom/\n");
      expect(ensureOpenezIgnore(root)).toBe(false);
      expect(fs.readFileSync(file, "utf8")).toBe("custom/\n");
    } finally {
      rmTempDir(root);
    }
  });

  it("skips files matched by the default patterns", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "openez-ignore-"));
    try {
      fs.mkdirSync(path.join(root, "vendor"));
      fs.writeFileSync(path.join(root, "vendor", "lib.go"), "package lib\n");
      fs.writeFileSync(path.join(root, "app.min.js"), "var a=1;\n");
      fs.writeFileSync(path.join(root, "app.js"), "export const a = 1;\n");
      ensureOpenezIgnore(root);

      const files = await scanWorkspaceFiles({ rootPath: root });
      expect(files.map((f) => f.relativePath)).toEqual(["app.js"]);
    } finally {
      rmTempDir(root);
    }
  });
});

describe("detectTranslatedDocs", () => {
  function makeDocs(root: string, dirs: string[]): void {
    for (const dir of dirs) {
      fs.mkdirSync(path.join(root, dir), { recursive: true });
      fs.writeFileSync(path.join(root, dir, "index.md"), "# Page\n");
    }
  }

  it("suggests translations in a commented block and keeps indexing them", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "openez-i18n-"));
    try {
      makeDocs(root, ["docs/en", "docs/es", "docs/zh-hant", "docs/img", "docs/js"]);

      expect(detectTranslatedDocs(root)).toEqual({
        docsDir: "docs",
        translations: ["docs/es/", "docs/zh-hant/"],
      });

      ensureOpenezIgnore(root);
      const content = fs.readFileSync(path.join(root, ".openezignore"), "utf8");
      expect(content).toContain("# docs/es/\n# docs/zh-hant/\n");

      const files = (await scanWorkspaceFiles({ rootPath: root })).map((f) =>
        f.relativePath.replace(/\\/g, "/"),
      );
      expect(files).toContain("docs/es/index.md");
      expect(files).toContain("docs/zh-hant/index.md");
    } finally {
      rmTempDir(root);
    }
  });

  it("needs English and at least two other languages", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "openez-i18n-"));
    try {
      makeDocs(root, ["docs/en", "docs/de", "docs/api"]);
      expect(detectTranslatedDocs(root)).toBeNull();

      ensureOpenezIgnore(root);
      expect(fs.readFileSync(path.join(root, ".openezignore"), "utf8")).not.toContain(
        "Translated docs",
      );
    } finally {
      rmTempDir(root);
    }
  });
});

describe("scanWorkspaceFiles", () => {
  it("treats an escaped \\! in an anchored ignore pattern as a literal character", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "openez-scan-"));
    try {
      for (const file of ["!gen/out.ts", "gen/out.ts", "src/a.ts"]) {
        fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
        fs.writeFileSync(path.join(root, file), "export const x = 1;\n");
      }
      for (const ignoreFile of [".gitignore", ".openezignore"]) {
        fs.writeFileSync(path.join(root, ignoreFile), "\\!gen/out.ts\n");
        const files = await scanWorkspaceFiles({ rootPath: root });
        expect(files.map((f) => f.relativePath).filter((p) => p.endsWith(".ts"))).toEqual([
          "gen/out.ts",
          "src/a.ts",
        ]);
        fs.rmSync(path.join(root, ignoreFile));
      }
    } finally {
      rmTempDir(root);
    }
  });

  it("never scans config files named like credentials or secrets", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "openez-scan-"));
    try {
      fs.mkdirSync(path.join(root, "config"));
      fs.mkdirSync(path.join(root, "src"));
      for (const file of [
        "config/credentials.json",
        "config/app-secrets.yaml",
        "service-account-prod.json",
        "deploy/secret.toml",
      ]) {
        fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
        fs.writeFileSync(path.join(root, file), '{"private_key":"x"}\n');
      }
      // Code that handles secrets is ordinary source and stays searchable.
      fs.writeFileSync(path.join(root, "src", "secrets.ts"), "export const load = 1;\n");
      fs.writeFileSync(path.join(root, "src", "credentials.ts"), "export const read = 1;\n");
      fs.writeFileSync(path.join(root, "config", "app.json"), '{"port":1}\n');

      for (const include of [undefined, "**/*.ts\n**/*.json\n**/*.yaml\n**/*.toml"]) {
        const files = await scanWorkspaceFiles({ rootPath: root, include });
        expect(files.map((f) => f.relativePath)).toEqual([
          "config/app.json",
          "src/credentials.ts",
          "src/secrets.ts",
        ]);
      }
    } finally {
      rmTempDir(root);
    }
  });

  it("skips common secret files by default and keeps look-alike source files", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "openez-scan-"));
    try {
      const secrets = [
        ".env",
        ".env.production",
        "web/.env.local",
        "prod.env",
        ".envrc",
        ".npmrc",
        ".docker/config.json",
        "appsettings.Production.json",
        "config/database.yml",
        "config/master.key",
        "config/credentials.yml.enc",
        "deploy/db-password.yaml",
        "deploy/apiToken.json",
        "deploy/smtp_passwd.ini",
        "certs/server.pem",
        "certs/server.KEY",
        "keys/id_rsa",
        "keys/id_ed25519_work",
        "keys/id_ed25519.backup.sql",
        "infra/prod.tfvars",
        "infra/terraform.tfstate",
        "infra/terraform.tfstate.backup",
        "docker-compose.yml",
        "docker-compose.prod.yaml",
      ];
      const kept = [
        ".env.example",
        ".env.production.sample",
        "keys/id_rsa.pub",
        "src/token.ts",
        "src/secret.go",
        "src/id_rsa.go",
        "src/tokenizer.json",
        "src/tokens.json",
        "config/app.json",
      ];
      for (const file of [...secrets, ...kept]) {
        fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
        fs.writeFileSync(path.join(root, file), "x\n");
      }

      // Explicit include that matches every file, dotfiles too: only the rules decide.
      const all = await scanWorkspaceFiles({ rootPath: root, include: "**/*\n**/.*\n**/.*/**" });
      expect(all.map((f) => f.relativePath).sort()).toEqual([...kept].sort());

      // Default include (native path when built, fast-glob otherwise).
      const byDefault = (await scanWorkspaceFiles({ rootPath: root })).map((f) => f.relativePath);
      expect(byDefault).toEqual([
        "config/app.json",
        "src/id_rsa.go",
        "src/secret.go",
        "src/token.ts",
        "src/tokenizer.json",
        "src/tokens.json",
      ]);
    } finally {
      rmTempDir(root);
    }
  });

  it("skips framework and cloud credential files and keeps ordinary config", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "openez-scan-"));
    try {
      const secrets = [
        "wp-config.php",
        "mysite/local_settings.py",
        "config/application.yml",
        "config/initializers/secret_token.rb",
        "src/main/resources/application-prod.yml",
        "src/main/resources/application-local.yaml",
        "functions/local.settings.json",
        "android/app/google-services.json",
        "ios/GoogleService-Info.plist",
        "myapp-firebase-adminsdk-abc12.json",
        "serviceAccountKey.json",
        "service_account.json",
        "gcp-key.json",
        "deploy/apiKey.yaml",
        "keys/api_key.toml",
        "deploy/clientapikey.json",
        "notes/password.txt",
        "kubeconfig.yaml",
        "clusters/prod-kubeconfig.yml",
        "clusters/kubeconfig-prod.json",
        "clusters/staging-kubeconfig.json",
        "compose.yaml",
        "compose.prod.yml",
        "group_vars/all/vault.yml",
        "sftp-config.json",
        "auth.json",
        "terraform.rc",
        "certs/AuthKey_ABC123.p8",
        "keys/server.ppk",
        "vpn/office.ovpn",
        "krb/service.keytab",
        "jwt.secret",
      ];
      const kept = [
        "wp-config-sample.php",
        "mysite/settings.py",
        "src/main/resources/application.yml",
        "firebase.json",
        "keymap.json",
        "locales/en/keys.json",
        "settings/key-bindings.json",
        "locales/en/auth.json",
        "src/kubeconfig.ts",
        "config/testdata/kubernetes_kubeconfig_with_apiserver.bad.yml",
        "config/testdata/http_token_file.bad.yml",
        "assets/settings/default_semantic_token_rules.json",
        "src/compose.ts",
        "src/vault.ts",
        "package.json",
      ];
      for (const file of [...secrets, ...kept]) {
        fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
        fs.writeFileSync(path.join(root, file), "x\n");
      }

      const all = await scanWorkspaceFiles({ rootPath: root, include: "**/*" });
      expect(all.map((f) => f.relativePath).sort()).toEqual([...kept].sort());

      // Default include: same answer for the indexed file types.
      const byDefault = (await scanWorkspaceFiles({ rootPath: root })).map((f) => f.relativePath);
      expect(byDefault.sort()).toEqual([...kept].sort());
    } finally {
      rmTempDir(root);
    }
  });

  it("re-includes a default-skipped file with a ! line in .openezignore", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "openez-scan-"));
    try {
      fs.writeFileSync(path.join(root, "docker-compose.yml"), "services: {}\n");
      fs.writeFileSync(path.join(root, "docker-compose.prod.yml"), "services: {}\n");
      fs.writeFileSync(path.join(root, "generated.yml"), "a: 1\n");
      fs.writeFileSync(path.join(root, "app.ts"), "export const app = 1;\n");
      fs.writeFileSync(path.join(root, ".gitignore"), "generated.yml\n");
      fs.writeFileSync(
        path.join(root, ".openezignore"),
        "!docker-compose.yml\n# cannot override .gitignore\n!generated.yml\n",
      );

      for (const include of [undefined, "**/*.ts\n**/*.yml"]) {
        const files = await scanWorkspaceFiles({ rootPath: root, include });
        expect(files.map((f) => f.relativePath)).toEqual(["app.ts", "docker-compose.yml"]);
      }
    } finally {
      rmTempDir(root);
    }
  });

  it("honors nested .gitignore files relative to their own directory", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "openez-scan-"));
    try {
      for (const file of [
        "app.ts",
        "gen.ts",
        "pkg/a/gen.ts",
        "pkg/a/keep.ts",
        "pkg/a/out/x.ts",
        "pkg/a/sub/out/y.ts",
        "pkg/b/out/z.ts",
        "pkg/b/drop.ts",
        "pkg/b/sub/drop.ts",
      ]) {
        fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
        fs.writeFileSync(path.join(root, file), "export const x = 1;\n");
      }
      // Anchored to pkg/a: only pkg/a/out, not pkg/a/sub/out or pkg/b/out.
      fs.writeFileSync(path.join(root, "pkg", "a", ".gitignore"), "/out/\ngen.ts\n");
      // A deeper file overrides a shallower one.
      fs.writeFileSync(path.join(root, ".gitignore"), "drop.ts\n");
      fs.writeFileSync(path.join(root, "pkg", "b", "sub", ".gitignore"), "!drop.ts\n");

      for (const include of [undefined, "**/*.ts"]) {
        const files = await scanWorkspaceFiles({ rootPath: root, include });
        expect(files.map((f) => f.relativePath)).toEqual([
          "app.ts",
          "gen.ts",
          "pkg/a/keep.ts",
          "pkg/a/sub/out/y.ts",
          "pkg/b/out/z.ts",
          "pkg/b/sub/drop.ts",
        ]);
      }
    } finally {
      rmTempDir(root);
    }
  });

  it("honors ! lines in .gitignore but not under an ignored directory", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "openez-scan-"));
    try {
      for (const file of ["logs/a.ts", "logs/keep.ts", "build-out/b.ts", "src/c.ts"]) {
        fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
        fs.writeFileSync(path.join(root, file), "export const x = 1;\n");
      }
      fs.writeFileSync(
        path.join(root, ".gitignore"),
        "logs/*\n!logs/keep.ts\nbuild-out/\n!build-out/b.ts\n",
      );

      for (const include of [undefined, "**/*.ts"]) {
        const files = await scanWorkspaceFiles({ rootPath: root, include });
        expect(files.map((f) => f.relativePath)).toEqual(["logs/keep.ts", "src/c.ts"]);
      }
    } finally {
      rmTempDir(root);
    }
  });

  it("does not let a negated .gitignore line ignore every file", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "openez-scan-"));
    try {
      fs.writeFileSync(path.join(root, ".gitignore"), ".env.*\n!.env.example\n");
      fs.writeFileSync(path.join(root, "app.ts"), "export const app = 1;\n");

      for (const include of [undefined, "**/*.ts"]) {
        const files = await scanWorkspaceFiles({ rootPath: root, include });
        expect(files.map((f) => f.relativePath)).toEqual(["app.ts"]);
      }
    } finally {
      rmTempDir(root);
    }
  });

  it("skips paths listed in .openezignore on both scan paths", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "openez-scan-"));
    try {
      fs.mkdirSync(path.join(root, "docs", "plans"), { recursive: true });
      fs.mkdirSync(path.join(root, "src"));
      fs.writeFileSync(path.join(root, "docs", "plans", "old.md"), "# Old plan\n");
      fs.writeFileSync(path.join(root, "notes.draft.md"), "# Draft\n");
      fs.writeFileSync(path.join(root, "src", "keep.ts"), "export const keep = 1;\n");
      fs.writeFileSync(
        path.join(root, ".openezignore"),
        "# agent plans\ndocs/plans/\n*.draft.md\n",
      );

      // No include → native fast path when available; explicit include → fast-glob path.
      for (const include of [undefined, "**/*.ts\n**/*.md"]) {
        const files = await scanWorkspaceFiles({ rootPath: root, include });
        expect(files.map((f) => f.relativePath)).toEqual(["src/keep.ts"]);
      }
    } finally {
      rmTempDir(root);
    }
  });

  it("keeps paths on ~ lines in .openezignore indexed on both scan paths", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "openez-scan-"));
    try {
      fs.mkdirSync(path.join(root, "tests", "fixtures"), { recursive: true });
      fs.mkdirSync(path.join(root, "src"));
      fs.writeFileSync(path.join(root, "tests", "fixtures", "sample.ts"), "export const a = 1;\n");
      fs.writeFileSync(path.join(root, "src", "keep.ts"), "export const keep = 1;\n");
      fs.writeFileSync(path.join(root, "~lock.md"), "# Lock\n");
      fs.writeFileSync(path.join(root, "old.md"), "# Old\n");
      fs.writeFileSync(
        path.join(root, ".openezignore"),
        "~tests/fixtures/\n~ old.md\n\\~lock.md\n",
      );

      for (const include of [undefined, "**/*.ts\n**/*.md"]) {
        const files = await scanWorkspaceFiles({ rootPath: root, include });
        // `\~lock.md` is a skip pattern for a name that starts with `~`.
        expect(files.map((f) => f.relativePath)).toEqual([
          "old.md",
          "src/keep.ts",
          "tests/fixtures/sample.ts",
        ]);
      }
    } finally {
      rmTempDir(root);
    }
  });

  it("does not read a .openezignore that links outside the project", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "openez-scan-"));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "openez-scan-outside-"));
    try {
      fs.mkdirSync(path.join(root, "src"));
      fs.writeFileSync(path.join(root, "src", "keep.ts"), "export const keep = 1;\n");
      fs.writeFileSync(path.join(root, "src", "other.ts"), "export const other = 1;\n");
      fs.writeFileSync(path.join(outside, "patterns"), "src/other.ts\n");
      fs.symlinkSync(path.join(outside, "patterns"), path.join(root, ".openezignore"));
      const files = await scanWorkspaceFiles({ rootPath: root, include: "**/*.ts" });
      expect(files.map((f) => f.relativePath)).toEqual(["src/keep.ts", "src/other.ts"]);

      // A link to a file inside the project is still read.
      fs.rmSync(path.join(root, ".openezignore"));
      fs.writeFileSync(path.join(root, "src", "ignore-list"), "src/other.ts\n");
      fs.symlinkSync(path.join(root, "src", "ignore-list"), path.join(root, ".openezignore"));
      const inside = await scanWorkspaceFiles({ rootPath: root, include: "**/*.ts" });
      expect(inside.map((f) => f.relativePath)).toEqual(["src/keep.ts"]);
    } finally {
      rmTempDir(root);
      rmTempDir(outside);
    }
  });

  it("includes Ruby, CoffeeScript, CSS, SCSS, Slim, Haml files", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "openez-scan-"));
    try {
      fs.writeFileSync(path.join(root, "app.rb"), "class App; end\n");
      fs.writeFileSync(path.join(root, "script.coffee"), "console.log 'hi'\n");
      fs.writeFileSync(path.join(root, "doc.litcoffee"), "# Title\n");
      fs.writeFileSync(path.join(root, "style.css"), ".a { color: red; }\n");
      fs.writeFileSync(path.join(root, "style.scss"), ".a { color: red; }\n");
      fs.writeFileSync(path.join(root, "style.sass"), ".a\n  color: red\n");
      fs.writeFileSync(path.join(root, "style.less"), ".a { color: red; }\n");
      fs.writeFileSync(path.join(root, "view.slim"), "h1 Hello\n");
      fs.writeFileSync(path.join(root, "view.haml"), "%h1 Hello\n");
      fs.mkdirSync(path.join(root, "node_modules"));
      fs.writeFileSync(path.join(root, "node_modules", "ignored.js"), "ignored\n");

      const files = await scanWorkspaceFiles({ rootPath: root });
      const relativePaths = files.map((f) => f.relativePath).sort();
      expect(relativePaths).toEqual(
        expect.arrayContaining([
          "app.rb",
          "script.coffee",
          "doc.litcoffee",
          "style.css",
          "style.scss",
          "style.sass",
          "style.less",
          "view.slim",
          "view.haml",
        ]),
      );
      expect(relativePaths).not.toContain("node_modules/ignored.js");
    } finally {
      rmTempDir(root);
    }
  });
});
