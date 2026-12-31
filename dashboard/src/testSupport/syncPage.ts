/** Ouvre une page de synchronisation contre un daemon simulé et note ce qui lui est demandé. */
import type { Platform } from "../platform";
import type { BridgeAnswer } from "../platform/contracts";
import { fakeDesktop } from "./fakeDesktop";
import { syncAnswers, type SyncAnswers } from "./syncFixtures";

export type SyncCall = [string, Record<string, unknown>];
export const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 10));

export function desktop(answers: SyncAnswers, over: Partial<Platform> = {}): { platform: Platform; calls: SyncCall[] } {
  const calls: SyncCall[] = [];
  const platform = fakeDesktop({
    request: async (command: string, payload: Record<string, unknown>) => {
      calls.push([command, payload]);
      const answer = answers[command] as { error?: string; details?: unknown } | undefined;
      return (
        answer === undefined || typeof answer.error === "string"
          ? { ok: false, error: { code: answer?.error ?? "not_supported", details: answer?.details } }
          : { ok: true, response: { payload: answer } }
      ) as unknown as BridgeAnswer;
    },
    ...over,
  } as never);
  return { platform, calls };
}

export const root = (): HTMLElement => document.querySelector("main")!;
export const dialog = (): HTMLElement => document.querySelector<HTMLElement>("[role=dialog]")!;
export const button = (label: string, scope: ParentNode = document): HTMLButtonElement =>
  [...scope.querySelectorAll<HTMLButtonElement>("button")].find((node) => node.textContent?.trim() === label)!;
export const press = async (label: string, scope?: ParentNode): Promise<void> => {
  button(label, scope).click();
  await flush();
};
export const sent = (calls: SyncCall[], command: string): Record<string, unknown>[] =>
  calls.filter(([name]) => name === command).map(([, payload]) => payload);

/** `answers` reste modifiable par le test : le daemon simulé répond avec sa valeur du moment. */
export async function openPage(
  render: (root: HTMLElement, platform: Platform) => Promise<void>,
  over: Partial<SyncAnswers> = {},
  platformOver: Partial<Platform> = {},
): Promise<{ calls: SyncCall[]; answers: SyncAnswers }> {
  const answers = syncAnswers(over);
  const { platform, calls } = desktop(answers, platformOver);
  await render(root(), platform);
  await flush();
  return { calls, answers };
}
