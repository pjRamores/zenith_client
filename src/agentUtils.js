export function asArray(value) {
  return Array.isArray(value) ? value : [];
}

export function activeFlag(record) {
  return record?.isActive !== false && record?.active !== false;
}

export function mappingTag(mapping) {
  return mapping?.tag ?? mapping?.descriptionTag ?? "";
}

export function mappingPrompt(mapping) {
  return mapping?.systemPrompt ?? mapping?.prompt ?? "";
}

export function agentMappings(agent) {
  return asArray(
    agent?.mappings ?? agent?.agentLlmMappings ?? agent?.llmMappings,
  )
    .filter((mapping) => mapping && typeof mapping === "object")
    .slice()
    .sort((a, b) => (a.priority ?? 0) - (b.priority ?? 0));
}

export function agentSkills(agent) {
  return asArray(agent?.skills ?? agent?.agentSkills)
    .filter((link) => link && typeof link === "object")
    .slice()
    .sort((a, b) => (a.priority ?? 0) - (b.priority ?? 0));
}

export function skillLinkId(link) {
  return link?.skillId ?? link?.skill?.id ?? null;
}

export function agentTools(agent) {
  return asArray(agent?.tools ?? agent?.agentTools)
    .map((link) => (typeof link === "string" ? link : link?.toolName ?? ""))
    .filter(Boolean);
}

export function toolCountLabel(agent) {
  const names = agentTools(agent);
  if (names.length === 0) return "all tools";
  return `${names.length} ${names.length === 1 ? "tool" : "tools"}`;
}

export function mappingInstanceId(mapping) {
  return (
    mapping?.llmInstanceId ??
    mapping?.instanceId ??
    mapping?.llmInstance?.id ??
    mapping?.instance?.id ??
    null
  );
}

export function agentName(agent) {
  return agent?.name ?? "";
}
