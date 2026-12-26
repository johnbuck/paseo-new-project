import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { usePaseo, useSettings } from "@getpaseo/plugin/client";
import { useEffect, useMemo, useState } from "react";
import { Pressable, ScrollView, Text, TextInput, View } from "react-native";
import { settings, type SettingsValues } from "../shared/settings";
import { DEFAULT_LEAKGUARD_TEMPLATE, DEFAULT_PROMPT_TEMPLATE, orchestratorPrompt } from "../shared/prompts";
import { FieldLabel } from "./ui";

type MaybeError = string | null;
type DelayText = string | null;
type CapText = string | null;

interface ProfileOption {
  id: string;
  name: string;
}

const GIT_HOSTS = [
  { id: "none", label: "None" },
  { id: "gitea", label: "Gitea" },
  { id: "github", label: "GitHub" },
] as const;

export function SettingsScreen({ theme, layout }: PluginSurfaceProps) {
  const paseo = usePaseo();
  const settingsState = useSettings(settings);
  const [profiles, setProfiles] = useState<ProfileOption[]>([]);
  const [draft, setDraft] = useState<SettingsValues | null>(null);
  const [savedAt, setSavedAt] = useState<MaybeError>(null);
  const [delayText, setDelayText] = useState<DelayText>(null);
  const [capText, setCapText] = useState<CapText>(null);
  const [showPreview, setShowPreview] = useState(false);

  useEffect(() => {
    let cancelled = false;
    paseo
      .config.get()
      .then((result) => {
        if (cancelled) return;
        const entries = (result.config.agentProfiles ?? []) as unknown[];
        setProfiles(
          entries
            .map((entry) =>
              typeof entry === "string"
                ? { id: entry, name: entry }
                : { id: String((entry as { id?: string }).id ?? (entry as { name?: string }).name ?? ""), name: String((entry as { name?: string }).name ?? (entry as { id?: string }).id ?? "") },
            )
            .filter((option) => option.name.length > 0),
        );
      })
      .catch(() => {
        if (!cancelled) setProfiles([]);
      });
    return () => {
      cancelled = true;
    };
  }, [paseo]);

  useEffect(() => {
    if (settingsState.status === "ready") {
      setDraft({ ...settingsState.values });
      setDelayText(String(settingsState.values.escalationDelaySeconds));
      setCapText(String(settingsState.values.agentDailyCap));
    }
  }, [settingsState.status, settingsState.status === "ready" ? settingsState.values : null, settingsState.status === "ready" ? settingsState.revision : null]);

  const styles = useMemo(
    () => ({
      screen: {
        flexGrow: 1,
        padding: layout.compact ? 16 : 24,
        gap: 6,
        backgroundColor: theme.colors.surface0,
      } as const,
      title: { color: theme.colors.foreground, fontSize: layout.compact ? 18 : 22 } as const,
      input: {
        borderWidth: 1,
        borderColor: theme.colors.border,
        borderRadius: 8,
        padding: 10,
        color: theme.colors.foreground,
        backgroundColor: theme.colors.surface1,
      } as const,
      optionRow: { flexDirection: "row" as const, gap: 8, alignItems: "center", paddingVertical: 4 } as const,
      optionText: { color: theme.colors.foreground, fontSize: 14 } as const,
      badge: { fontSize: 14, width: 20, textAlign: "center" as const } as const,
      button: {
        marginTop: 16,
        padding: 12,
        borderRadius: 10,
        backgroundColor: theme.colors.accent,
      } as const,
      buttonText: { color: theme.colors.accentForeground, textAlign: "center" as const, fontSize: 15 } as const,
      note: { color: theme.colors.foregroundMuted, fontSize: 12, marginTop: 4 } as const,
      error: { color: theme.colors.statusDanger, fontSize: 13, marginTop: 8 } as const,
      ok: { color: theme.colors.statusSuccess, fontSize: 13, marginTop: 8 } as const,
      section: { color: theme.colors.foreground, fontSize: 15, fontWeight: "600", marginTop: 14 } as const,
      editor: {
        borderWidth: 1,
        borderColor: theme.colors.border,
        borderRadius: 8,
        padding: 10,
        color: theme.colors.foreground,
        backgroundColor: theme.colors.surface1,
        minHeight: layout.compact ? 220 : 320,
        textAlignVertical: "top" as const,
        fontSize: 13,
      } as const,
      linkRow: { flexDirection: "row" as const, gap: 16, alignItems: "center", marginTop: 6 } as const,
      link: { color: theme.colors.accent, fontSize: 13 } as const,
      preview: {
        borderWidth: 1,
        borderColor: theme.colors.border,
        borderRadius: 8,
        padding: 10,
        color: theme.colors.foreground,
        backgroundColor: theme.colors.surface1,
        fontSize: 13,
        marginTop: 6,
      } as const,
    }),
    [theme, layout.compact],
  );

  if (settingsState.status !== "ready" || !draft) {
    return (
      <View style={styles.screen}>
        <Text style={styles.title}>New project settings</Text>
        <Text style={styles.note}>
          {settingsState.status === "loading"
            ? "Loading settings…"
            : settingsState.status === "error" || settingsState.status === "invalid"
              ? settingsState.error
              : ""}
        </Text>
      </View>
    );
  }

  const revision = settingsState.status === "ready" ? settingsState.revision : "";

  const update = <K extends keyof SettingsValues>(key: K, value: SettingsValues[K]) =>
    setDraft((current) => (current ? { ...current, [key]: value } : current));

  async function save() {
    if (!draft) return;
    const clamped = {
      ...draft,
      // Clamp whatever partial text is in the field into the valid range.
      escalationDelaySeconds: Math.min(Math.max(draft.escalationDelaySeconds, 5), 86400),
      agentDailyCap: Math.min(Math.max(draft.agentDailyCap, 0), 1000),
    };
    setDelayText(String(clamped.escalationDelaySeconds));
    setCapText(String(clamped.agentDailyCap));
    const ok = await settingsState.save(clamped, revision);
    if (ok) setSavedAt(new Date().toISOString());
  }

  function renderProfilePicker(key: "orchestratorProfile" | "builderProfile", label: string) {
    const current = draft;
    return (
      <View key={key}>
        <Text style={styles.section}>{label}</Text>
        {profiles.length === 0 || !current ? (
          <Text style={styles.note}>No agent profiles found on this daemon.</Text>
        ) : (
          profiles.map((profile) => {
            const selected = current[key] === profile.name;
            return (
              <Pressable
                key={profile.id}
                accessibilityRole="button"
                accessibilityLabel={`Use ${profile.name} for ${label}`}
                style={styles.optionRow}
                onPress={() => update(key, profile.name)}
              >
                <Text style={{ ...styles.badge, color: selected ? theme.colors.accent : theme.colors.foregroundMuted }}>
                  {selected ? "●" : "○"}
                </Text>
                <Text style={styles.optionText}>{profile.name}</Text>
              </Pressable>
            );
          })
        )}
      </View>
    );
  }

  function renderTemplateEditor(
    key: "promptTemplate" | "leakguardPromptTemplate",
    label: string,
    fallback: string,
    note: string,
  ) {
    const current = draft;
    if (!current) return null;
    // An empty stored value means the built-in default: show the default
    // text, and store "" again whenever the field matches it exactly.
    const custom = current[key].trim().length > 0;
    return (
      <View key={key}>
        <Text style={styles.section}>
          {label} {custom ? "(custom)" : "(default)"}
        </Text>
        <TextInput
          style={styles.editor}
          value={custom ? current[key] : fallback}
          onChangeText={(value) => update(key, value === fallback ? "" : value)}
          multiline
          scrollEnabled={false}
          autoCapitalize="none"
          autoCorrect={false}
          accessibilityLabel={`${label} text`}
        />
        <View style={styles.linkRow}>
          <Pressable accessibilityRole="button" accessibilityLabel={`Reset ${label} to the default`} onPress={() => update(key, "")}>
            <Text style={styles.link}>Reset to default</Text>
          </Pressable>
        </View>
        <Text style={styles.note}>{note}</Text>
      </View>
    );
  }

  const previewText = showPreview
    ? orchestratorPrompt({
        builderProfile: draft.builderProfile,
        leakguard: draft.leakguardEnabled,
        remote: draft.gitHost === "none" ? undefined : draft.gitHost,
        template: draft.promptTemplate,
        leakguardTemplate: draft.leakguardPromptTemplate,
      })
    : "";

  return (
    <ScrollView style={{ flex: 1, backgroundColor: theme.colors.surface0 }} contentContainerStyle={styles.screen}>
      <Text style={styles.title}>New project settings</Text>

      <Text style={styles.section}>Project root</Text>
      <TextInput
        style={styles.input}
        value={draft.root}
        onChangeText={(value) => update("root", value)}
        placeholder="~/Projects"
        placeholderTextColor={theme.colors.foregroundMuted}
        autoCapitalize="none"
        autoCorrect={false}
      />
      <Text style={styles.note}>Absolute path or ~ prefix. New projects are created inside it.</Text>

      {renderProfilePicker("orchestratorProfile", "Orchestrator profile")}
      {renderProfilePicker("builderProfile", "Builder profile")}

      <Text style={styles.section}>BMAD tools</Text>
      <TextInput
        style={styles.input}
        value={draft.bmadTools}
        onChangeText={(value) => update("bmadTools", value)}
        placeholder="claude-code,opencode,pi,hermes"
        placeholderTextColor={theme.colors.foregroundMuted}
        autoCapitalize="none"
        autoCorrect={false}
      />
      <Text style={styles.note}>Comma-separated tool IDs passed to the BMAD installer.</Text>

      <Text style={styles.section}>Git host</Text>
      {GIT_HOSTS.map((option) => {
        const selected = draft.gitHost === option.id;
        return (
          <Pressable
            key={option.id}
            accessibilityRole="button"
            accessibilityLabel={`Use ${option.label} as the git host for new projects`}
            style={styles.optionRow}
            onPress={() => update("gitHost", option.id)}
          >
            <Text style={{ ...styles.badge, color: selected ? theme.colors.accent : theme.colors.foregroundMuted }}>
              {selected ? "●" : "○"}
            </Text>
            <Text style={styles.optionText}>{option.label}</Text>
          </Pressable>
        );
      })}
      <FieldLabel theme={theme}>Gitea base address</FieldLabel>
      <TextInput
        style={styles.input}
        value={draft.giteaBase}
        onChangeText={(value) => update("giteaBase", value)}
        placeholder="https://git.example.com/team"
        placeholderTextColor={theme.colors.foregroundMuted}
        autoCapitalize="none"
        autoCorrect={false}
        accessibilityLabel="Gitea base address"
      />
      <Text style={styles.note}>
        With Gitea or GitHub set, each new project gets an origin remote named after its directory slug; the plugin commits
        and pushes nothing. Gitea: the base address includes the owner or organisation, the instance must have
        push-to-create enabled, and the first push creates the repository with the visibility the instance gives
        push-created repositories. GitHub: the GitHub CLI (gh) must be on the daemon's PATH and logged in; a private,
        empty repository is created while provisioning. A name already taken on the host stops provisioning at the remote
        step. No token belongs in these settings.
      </Text>

      <Text style={styles.section}>Leak guard</Text>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Toggle arming Unjangled Leakguard in new projects"
        style={styles.optionRow}
        onPress={() => update("leakguardEnabled", !draft.leakguardEnabled)}
      >
        <Text style={{ ...styles.badge, color: draft.leakguardEnabled ? theme.colors.accent : theme.colors.foregroundMuted }}>
          {draft.leakguardEnabled ? "☑" : "☐"}
        </Text>
        <Text style={styles.optionText}>Arm Unjangled Leakguard in every new project</Text>
      </Pressable>
      <TextInput
        style={styles.input}
        value={draft.leakguardPath}
        onChangeText={(value) => update("leakguardPath", value)}
        placeholder="~/.local/share/leakguard/current/bin/leakguard"
        placeholderTextColor={theme.colors.foregroundMuted}
        autoCapitalize="none"
        autoCorrect={false}
      />
      <Text style={styles.note}>
        While on, each new repository's commit and push hooks are armed right after git init, and the orchestrator
        prompt carries the leak guard rules. Provisioning stops at preflight if the leakguard binary is not at this
        path.
      </Text>

      <Text style={styles.section}>Agent tools</Text>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Toggle the new_project and orchestrator_prompt agent tools"
        style={styles.optionRow}
        onPress={() => update("agentToolEnabled", !draft.agentToolEnabled)}
      >
        <Text style={{ ...styles.badge, color: draft.agentToolEnabled ? theme.colors.accent : theme.colors.foregroundMuted }}>
          {draft.agentToolEnabled ? "☑" : "☐"}
        </Text>
        <Text style={styles.optionText}>Offer new_project and orchestrator_prompt to top-level agents</Text>
      </Pressable>
      <Text style={styles.note}>
        While on, any agent with no parent is offered both tools; sub-agents get neither. Every plugin start, stop or
        reload reopens open agent sessions once, before their next prompt; switching this toggle does the same.
      </Text>

      <Text style={styles.section}>Agent tool daily cap</Text>
      <TextInput
        style={styles.input}
        value={capText ?? String(draft.agentDailyCap)}
        onChangeText={(value) => {
          // Keep the raw text while typing; an emptied or partial field must
          // not snap the input back to a placeholder value mid-edit.
          setCapText(value);
          const parsed = Number.parseInt(value, 10);
          if (Number.isFinite(parsed)) update("agentDailyCap", parsed);
        }}
        onBlur={() => {
          const parsed = Number.parseInt(capText ?? "", 10);
          const next = Number.isFinite(parsed) ? Math.min(Math.max(parsed, 0), 1000) : draft.agentDailyCap;
          setCapText(String(next));
        }}
        keyboardType="number-pad"
      />
      <Text style={styles.note}>
        Most projects per day that agents may create through new_project, counted across restarts. 0 turns agent-created
        projects off; the slash command and Command Center form are never capped.
      </Text>

      <Text style={styles.section}>Escalation delay (seconds)</Text>
      <TextInput
        style={styles.input}
        value={delayText ?? String(draft.escalationDelaySeconds)}
        onChangeText={(value) => {
          // Keep the raw text while typing; an emptied or partial field must
          // not snap the input back to a placeholder value mid-edit.
          setDelayText(value);
          const parsed = Number.parseInt(value, 10);
          if (Number.isFinite(parsed)) update("escalationDelaySeconds", parsed);
        }}
        onBlur={() => {
          const parsed = Number.parseInt(delayText ?? "", 10);
          const next = Number.isFinite(parsed) ? Math.min(Math.max(parsed, 5), 86400) : draft.escalationDelaySeconds;
          setDelayText(String(next));
        }}
        keyboardType="number-pad"
      />
      <Text style={styles.note}>
        How long a plugin-owned sub-agent permission request may stay pending before its orchestrator gets one
        reminder. Minimum 5.
      </Text>

      {renderTemplateEditor(
        "promptTemplate",
        "Orchestrator prompt",
        DEFAULT_PROMPT_TEMPLATE,
        "The full prompt every new orchestrator receives. Placeholders: {{builderProfile}} is the builder profile name; {{leakguard}} is the leak guard section below, present only while the leak guard is on; {{remote}} is the remote section, present only while a git host is set; {{provenance}} names the requesting agent for agent-created projects; {{goal}} is the fenced project goal. The provenance and goal blocks are generated so untrusted text stays fenced as data; if you remove their placeholders they are added at the end. Changes apply to projects created after you save.",
      )}

      {renderTemplateEditor(
        "leakguardPromptTemplate",
        "Leak guard prompt section",
        DEFAULT_LEAKGUARD_TEMPLATE,
        "Inserted at {{leakguard}} while the leak guard toggle is on; ignored while it is off.",
      )}

      <View style={styles.linkRow}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={showPreview ? "Hide the prompt preview" : "Show the prompt preview"}
          onPress={() => setShowPreview((value) => !value)}
        >
          <Text style={styles.link}>{showPreview ? "Hide preview" : "Preview the prompt"}</Text>
        </Pressable>
      </View>
      {showPreview ? (
        <Text style={styles.preview} selectable>
          {previewText}
        </Text>
      ) : null}
      {showPreview ? (
        <Text style={styles.note}>
          Built from the unsaved values above with the current builder profile, leak guard toggle and git host, for a
          project with no goal.
        </Text>
      ) : null}

      {settingsState.saveError ? <Text style={styles.error}>{settingsState.saveError}</Text> : null}
      {savedAt && !settingsState.saving ? <Text style={styles.ok}>Saved {savedAt}</Text> : null}
      <Pressable accessibilityRole="button" accessibilityLabel="Save settings" style={styles.button} onPress={save} disabled={settingsState.saving}>
        <Text style={styles.buttonText}>{settingsState.saving ? "Saving…" : "Save"}</Text>
      </Pressable>
    </ScrollView>
  );
}
