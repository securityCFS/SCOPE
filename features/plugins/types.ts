export type PluginSettingField = {
  key: string;
  type: string;
  label: string;
  placeholder?: string;
  default?: string;
  requiredWhenEnabled?: boolean;
  options?: { value: string; label: string }[];
};

export type PluginSlotField = {
  key: string;
  type: "text" | "textarea" | "select" | "checkbox";
  label: string;
  placeholder?: string;
  default?: string;
  required?: boolean;
  options?: { value: string; label: string }[];
};

export type PluginNewSessionSlot = {
  pluginId: string;
  pluginName: string;
  id: string;
  label: string;
  description?: string;
  action: string;
  fields?: PluginSlotField[];
};

export type PluginConversationPanelSlot = {
  pluginId: string;
  pluginName: string;
  id: string;
  label: string;
  icon?: string;
  action: string;
  description?: string;
  live?: boolean;
};

export type PluginTopbarPanelSlot = {
  pluginId: string;
  pluginName: string;
  id: string;
  label: string;
  icon?: string;
  action: string;
  description?: string;
  live?: boolean;
  badge?: string;
  badgeTone?: "neutral" | "accent" | "success" | "warning" | "danger";
};

export type PluginSlotsResponse = {
  protocolVersion: number;
  newSession: PluginNewSessionSlot[];
  conversationPanels: PluginConversationPanelSlot[];
  topbarPanels: PluginTopbarPanelSlot[];
};

export type PluginPanelAction = {
  id: string;
  label: string;
  tone?: "default" | "accent" | "danger";
  confirm?: string;
  input?: Record<string, unknown>;
};

export type PluginPanelItem = {
  id: string;
  title: string;
  subtitle?: string;
  body?: string;
  badge?: string;
  badgeTone?: "neutral" | "accent" | "success" | "warning" | "danger";
  meta?: string;
  code?: string;
  actions?: PluginPanelAction[];
};

export type PluginPanelSection = {
  title: string;
  emptyText?: string;
  items: PluginPanelItem[];
};

export type PluginPanelForm = {
  id: string;
  title: string;
  action: string;
  submitLabel: string;
  fields: PluginSlotField[];
};

export type PluginPanelPayload = {
  resultType?: string;
  summary?: string;
  badges?: { label: string; tone?: "neutral" | "accent" | "success" | "warning" | "danger" }[];
  notice?: { tone?: "info" | "success" | "warning" | "error"; text: string };
  sections?: PluginPanelSection[];
  forms?: PluginPanelForm[];
  data?: Record<string, unknown>;
};

export type PluginDescriptor = {
  source?: "builtin" | "local";
  manifest: {
    protocolVersion: number;
    id: string;
    name: string;
    version: string;
    description: string;
    capabilities?: string[];
    permissions: string[];
    settings: PluginSettingField[];
    actions: {
      id: string;
      label: string;
      result: string;
      concurrency?: string;
      surface?: "card" | "slot";
    }[];
    view?: string;
    slots?: {
      newSession?: Omit<PluginNewSessionSlot, "pluginId" | "pluginName">;
      conversationPanel?: Omit<PluginConversationPanelSlot, "pluginId" | "pluginName">;
      topbarPanel?: Omit<PluginTopbarPanelSlot, "pluginId" | "pluginName">;
    };
  };
  enabled: boolean;
  revision: number;
  config: Record<string, string>;
  configuredSecrets?: string[];
  status: { state: string; scannedAt: string | null; error: string | null };
};
