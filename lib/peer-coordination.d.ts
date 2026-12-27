export type PeerAccessMode = "off" | "peek" | "ask";
export type PeerDeliveryMode = "queue" | "steer";
export type PeerTier = "same_cwd" | "cross_cwd_running" | "cross_host_running";

export type PeerCoordPolicy = {
  enabled: boolean;
  sameCwd: {
    mode: PeerAccessMode;
    allowWake: boolean;
    recentActiveMinutes: number;
  };
  crossCwdRunning: {
    mode: PeerAccessMode;
  };
  crossHostRunning: {
    mode: PeerAccessMode;
  };
  defaultDelivery: PeerDeliveryMode;
  maxBroadcastTargets: number;
  maxHops: number;
};

export type ParsedPeerInquiry = {
  inquiryId: string;
  hop: number;
  maxHops: number;
  fromLabel: string;
  question: string;
  preview: string;
};

export const PEER_ACCESS_MODES: readonly PeerAccessMode[];
export const PEER_DELIVERY_MODES: readonly PeerDeliveryMode[];
export const PEER_TIERS: readonly PeerTier[];
export const DEFAULT_PEER_COORD_POLICY: PeerCoordPolicy;

export function cloneDefaultPeerCoordPolicy(): PeerCoordPolicy;
export function normalizePeerCoordPolicy(
  raw: unknown,
  options?: { strict?: boolean },
): PeerCoordPolicy;
export function normalizeCwdPath(raw: string): string;
export function isSameCwd(a: string, b: string): boolean;
export function formatPeerInquiryEnvelope(input: {
  inquiryId: string;
  hop?: number;
  maxHops?: number;
  callerProvider?: string;
  callerHost?: string;
  callerCwd?: string;
  callerTitle?: string;
  question: string;
}): string;
export function parsePeerInquiryEnvelope(
  rawText: string,
): ParsedPeerInquiry | null;
export function peerCoordToolAction(
  toolName?: string,
): "list" | "peek" | "ask" | "reply" | null;
