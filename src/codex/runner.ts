import fs from "node:fs";
import path from "node:path";

import {
  AppServerCodexRunner,
  type CodexHistoryMessage,
  type CodexSkillsList,
  type CodexModelOption,
  type CodexRunnerInput,
  type CodexRuntimeInfo
} from "./app-server-runner.js";
import { CodexExecRunner, resolveCodexCommand, type CodexRunResult } from "./exec-runner.js";
import type { CodexApprovalPolicy, CodexExecSandbox } from "./sandbox.js";

export type CodexBackend = "auto" | "app-server" | "exec";

export type HybridCodexRunnerOptions = {
  backend: CodexBackend;
  codexBin?: string;
  execSandbox?: CodexExecSandbox;
  approvalPolicy?: CodexApprovalPolicy;
  timeoutMs?: number;
};

export class HybridCodexRunner {
  private appServer: AppServerCodexRunner;
  private readonly appServerOperations = new Set<Promise<unknown>>();
  private appServerIdentity?: string;
  private refreshPromise?: Promise<void>;
  private replacement?: AppServerCodexRunner;
  private failedUpdate?: { identity: string; retryAt: number };
  private closed = false;
  private readonly exec: CodexExecRunner;
  private readonly isolatedExec: CodexExecRunner;

  constructor(private readonly options: HybridCodexRunnerOptions) {
    this.appServer = this.createAppServerRunner();
    this.exec = new CodexExecRunner({
      codexBin: options.codexBin,
      approvalPolicy: options.approvalPolicy,
      sandbox: options.execSandbox,
      timeoutMs: options.timeoutMs
    });
    this.isolatedExec = new CodexExecRunner({
      codexBin: options.codexBin,
      approvalPolicy: "never",
      sandbox: "read-only",
      timeoutMs: 45_000
    });
  }

  async run(input: CodexRunnerInput): Promise<CodexRunResult> {
    const requiresAppServerForStreaming = Boolean(input.onDelta || input.onProgress);
    if (this.options.backend === "exec" && !requiresAppServerForStreaming) {
      return this.exec.run(input);
    }
    return this.withAppServer(async (appServer) => {
      try {
        return await appServer.run(input);
      } catch (error) {
        if (this.options.backend === "app-server" || !await appServer.closeAndWait()) {
          throw error;
        }
        if (!this.closed && this.appServer === appServer) {
          this.appServer = this.createAppServerRunner();
        }
        const fallback = await this.exec.run({
          ...input,
          onDelta: undefined,
          onProgress: undefined
        });
        return {
          ...fallback,
          text: `Warning: Codex app-server was unavailable, used codex exec fallback.\n\n${fallback.text}`,
          usedExecFallback: true
        };
      }
    });
  }

  runIsolated(input: Omit<CodexRunnerInput, "threadId">): Promise<CodexRunResult> {
    return this.isolatedExec.runIsolated(input);
  }

  async stop(threadId?: string): Promise<void> {
    await Promise.all([
      this.appServer.stop(threadId),
      this.exec.stop(threadId),
      this.isolatedExec.stop(threadId)
    ]);
  }

  async getHistory(threadId: string): Promise<CodexHistoryMessage[]> {
    return this.withAppServer((runner) => runner.getHistory(threadId));
  }

  async getRuntimeInfo(cwd: string, threadId?: string): Promise<CodexRuntimeInfo> {
    return this.withAppServer((runner) => runner.getRuntimeInfo(cwd, threadId));
  }

  async listSkills(cwds: string[]): Promise<CodexSkillsList> {
    return this.withAppServer((runner) => runner.listSkills(cwds));
  }

  async setSkillEnabled(path: string, enabled: boolean): Promise<void> {
    return this.withAppServer((runner) => runner.setSkillEnabled(path, enabled));
  }

  async listModels(): Promise<CodexModelOption[]> {
    return this.withAppServer((runner) => runner.listModels());
  }

  close(): void {
    this.closed = true;
    this.replacement?.close();
    this.appServer.close();
    this.exec.close();
    this.isolatedExec.close();
  }

  private async withAppServer<T>(operation: (runner: AppServerCodexRunner) => Promise<T>): Promise<T> {
    if (this.closed) throw new Error("Codex runner is closed");
    if (!this.refreshPromise) {
      const identity = codexInstallationIdentity(this.options.codexBin ?? "codex");
      if (!this.appServerIdentity) this.appServerIdentity = identity;
      if (identity && identity !== this.appServerIdentity &&
          (this.failedUpdate?.identity !== identity || Date.now() >= this.failedUpdate.retryAt)) {
        this.refreshPromise = this.refreshAppServer(identity).finally(() => {
          this.refreshPromise = undefined;
        });
      }
    }
    if (this.refreshPromise) await this.refreshPromise;
    if (this.closed) throw new Error("Codex runner is closed");

    const pending = operation(this.appServer);
    this.appServerOperations.add(pending);
    try {
      return await pending;
    } finally {
      this.appServerOperations.delete(pending);
    }
  }

  private async refreshAppServer(identity: string): Promise<void> {
    // New operations wait for this promise; stop() can still interrupt the old server.
    await Promise.allSettled([...this.appServerOperations]);
    if (this.closed) return;
    const replacement = this.createAppServerRunner();
    this.replacement = replacement;
    try {
      await replacement.connect();
      if (this.closed) return;
      const previous = this.appServer;
      this.appServer = replacement;
      this.appServerIdentity = identity;
      this.failedUpdate = undefined;
      previous.close();
    } catch {
      replacement.close();
      if (!this.closed) {
        this.failedUpdate = { identity, retryAt: Date.now() + 30_000 };
        console.warn("Updated Codex app-server did not initialize; keeping the previous process.");
      }
    } finally {
      this.replacement = undefined;
    }
  }

  private createAppServerRunner(): AppServerCodexRunner {
    return new AppServerCodexRunner({
      codexBin: this.options.codexBin,
      approvalPolicy: this.options.approvalPolicy,
      sandbox: this.options.execSandbox,
      requestTimeoutMs: this.options.timeoutMs
    });
  }
}

// Following the launcher symlink detects standalone releases; inode and timestamps
// also detect replacement of a launcher at the same path.
function codexInstallationIdentity(codexBin: string): string | undefined {
  const { command, argsPrefix } = resolveCodexCommand(codexBin);
  const entry = argsPrefix[0] ?? command;
  const direct = Boolean(argsPrefix.length) || /[\\/]/.test(entry);
  const names = process.platform === "win32" && !path.extname(entry) ? [entry, entry + ".exe"] : [entry];
  const candidates = direct
    ? [path.resolve(entry)]
    : (process.env.PATH ?? "").split(path.delimiter).flatMap((directory) =>
      names.map((name) => path.join(directory, name)));
  for (const candidate of candidates) {
    try {
      const resolved = fs.realpathSync(candidate);
      const stat = fs.statSync(resolved);
      if (!stat.isFile()) continue;
      if (!argsPrefix.length && process.platform !== "win32") fs.accessSync(resolved, fs.constants.X_OK);
      return JSON.stringify([resolved, stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs]);
    } catch {
      // Another PATH entry may resolve, or the updater is between filesystem operations.
    }
  }
}
