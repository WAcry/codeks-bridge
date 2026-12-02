import type { ResponsesRequest } from "./types.ts";

/** Project only the effort field onto the target protocol's representation. */
export function adaptEffortUpdates(request: ResponsesRequest, enabled: boolean, nativePerMessage = false): ResponsesRequest {
  if ((enabled && nativePerMessage) || !Array.isArray(request.input)) return request;
  if (!request.input.some(item => item?.type === "configuration_update")) return request;
  let latestEffort: string | undefined;
  const input = request.input.flatMap(item => {
    if (item?.type !== "configuration_update" || item.reasoning?.effort === undefined) return [item];
    const { effort, ...reasoning } = item.reasoning;
    if (enabled && typeof effort !== "string") return [item];
    latestEffort = effort;
    const update = { ...item };
    if (Object.keys(reasoning).length) update.reasoning = reasoning;
    else delete update.reasoning;
    return Object.keys(update).some(key => key !== "type" && key !== "id") ? [update] : [];
  });
  if (latestEffort === undefined) return request;
  return {
    ...request, input,
    ...(enabled ? { reasoning: { ...request.reasoning, effort: latestEffort } } : {}),
  };
}
