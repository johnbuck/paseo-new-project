import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo } from "react";
import { ScrollView, Text, View } from "react-native";
import { readRestartParams } from "./restart-params";

type MaybeError = string | null;

type AgentId = string;

/**
 * The agents whose result this client has already announced. The set outlives
 * any one mount of the screen, so returning to the result shows it again
 * without replaying the toast or the hand-over to the agent. A full page load
 * starts the set empty, so a result is announced once more after that.
 */
const announced = new Set<AgentId>();

/**
 * The visible result of `/restart-orchestrator`. The first time it sees a
 * result it toasts the outcome and, when the host offers agent navigation,
 * hands over to the new agent at once; without navigation this screen stays
 * as the result.
 */
export function RestartResultScreen({ theme, layout, params, navigation }: PluginScreenProps) {
  const toast = useToast();
  const outcome = useMemo(() => readRestartParams(params), [params]);

  useEffect(() => {
    if (!outcome || announced.has(outcome.agentId)) return;
    announced.add(outcome.agentId);
    toast.show(
      outcome.shared
        ? `An orchestrator restart for ${outcome.projectName} was already in flight; this request joined it and shares the same orchestrator.`
        : `Started a new orchestrator for ${outcome.projectName} in ${outcome.workspaceTitle}.`,
      { variant: "success" },
    );
    for (const notice of outcome.notices) toast.show(notice, { variant: "warning" });
    if (typeof navigation?.openAgent === "function") navigation.openAgent({ agentId: outcome.agentId });
  }, [outcome, navigation]);

  const error: MaybeError = outcome ? null : "No restart result to show. Run /restart-orchestrator in a project's composer.";

  const styles = useMemo(
    () => ({
      screen: {
        flexGrow: 1,
        padding: layout.compact ? 16 : 24,
        gap: 10,
        backgroundColor: theme.colors.surface0,
      } as const,
      title: { color: theme.colors.foreground, fontSize: layout.compact ? 18 : 22 } as const,
      report: { color: theme.colors.foreground, fontSize: 14 } as const,
      warning: { color: theme.colors.statusWarning, fontSize: 13 } as const,
      error: { color: theme.colors.statusDanger, fontSize: 13 } as const,
    }),
    [theme, layout.compact],
  );

  return (
    <ScrollView style={{ flex: 1, backgroundColor: theme.colors.surface0 }} contentContainerStyle={styles.screen}>
      <Text style={styles.title}>Restart orchestrator</Text>
      {outcome ? (
        <View style={{ gap: 6 }}>
          <Text style={styles.report}>
            {outcome.shared
              ? `This request joined an orchestrator restart already in flight for ${outcome.projectName}; the goal in this request was not used.`
              : `Started a new orchestrator for ${outcome.projectName}.`}
          </Text>
          <Text style={styles.report}>Workspace: {outcome.workspaceTitle}</Text>
          <Text style={styles.report}>Agent: {outcome.agentId}</Text>
          {outcome.notices.map((notice, index) => (
            <Text key={`${index}-${notice}`} style={styles.warning}>
              {notice}
            </Text>
          ))}
        </View>
      ) : null}
      {error ? <Text style={styles.error}>{error}</Text> : null}
    </ScrollView>
  );
}
