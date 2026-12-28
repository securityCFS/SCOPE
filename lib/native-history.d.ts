export type NativeHistoryEntry = {
  id?: string;
  role: string;
  text: string;
  activity?: string;
  title?: string;
  createdAt?: string;
  truncated?: boolean;
};

export type SpoolTurnEntry = {
  id: string;
  prompt: string;
  text?: string;
  partial?: string;
  status: string;
  createdAt?: number;
  completedAt?: number;
  error?: string;
  errorCode?: string;
  events?: Array<{ kind?: string; text?: string; at?: number }>;
};

export function promptsMatch(messageText: string, turnPrompt: string): boolean;

export function historyContainsUserPrompt(
  messages: NativeHistoryEntry[],
  prompt: string,
  sinceMs?: number,
): boolean;

export function historyContainsUserTurn(
  messages: NativeHistoryEntry[],
  turn: SpoolTurnEntry,
): boolean;

export function historyContainsAssistantMessage(
  messages: NativeHistoryEntry[],
  text: string,
  sinceMs?: number,
): boolean;

export function historyContainsTurn(
  messages: NativeHistoryEntry[],
  turn: SpoolTurnEntry,
): boolean;

export function splitHistoryForActiveSpool<M extends NativeHistoryEntry>(
  messages: M[],
  visibleTurns: SpoolTurnEntry[],
): { messages: M[]; trimmed: boolean };

export function visibleSpoolTurns<T extends SpoolTurnEntry>(
  messages: NativeHistoryEntry[],
  turns: T[],
): T[];

export function mergeNativeHistory<
  H extends {
    messages: NativeHistoryEntry[];
    limited?: boolean;
    nextBefore?: number | null;
    reset?: boolean;
    summaryOnly?: boolean;
  },
>(previous: H | null, incoming: H): H;

export function mergeLiveTurnEvents<
  T extends {
    id: string;
    truncated?: boolean;
    events?: Array<{
      kind?: string;
      at?: number;
      id?: string;
      controlId?: string;
      childId?: string;
      name?: string;
      text?: string;
    }>;
  },
>(previousTurns: T[] | undefined, incomingTurns: T[]): T[];

export function stableLiveEventKeys(
  events: Array<{
    kind?: string;
    at?: number;
    id?: string;
    controlId?: string;
    childId?: string;
    name?: string;
    text?: string;
  }>,
): string[];
