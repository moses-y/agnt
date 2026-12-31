/** Formats provider_fallback, provider_recovered, and model_refusal stream events for Chat.vue. */
export function describeProviderFallback(data) {
  const fromP = data?.from?.provider || 'primary';
  const fromM = data?.from?.model ? `/${data.from.model}` : '';
  const toP = data?.to?.provider || 'fallback';
  const toM = data?.to?.model ? `/${data.to.model}` : '';
  const reason = data?.reason ? ` (${data.reason})` : '';
  return {
    activityText: `Provider failover: ${fromP}${fromM} → ${toP}${toM}${reason}`,
    statusText: `Switched to ${toP}${toM} — continuing…`,
    toast: {
      id: Date.now(),
      title: 'Model fallback detected',
      detail: `${data?.from?.model || fromP} → ${data?.to?.model || toP}${reason}`,
      kind: 'warning',
    },
  };
}

export function describeModelRefusal(data) {
  const modelLabel = data?.model || 'model';
  const cat = data?.category ? ` (${data.category})` : '';
  const detail = data?.explanation ? `${modelLabel}${cat}: ${data.explanation}` : `${modelLabel}${cat}`;
  return {
    activityText: `Model refusal: ${detail}`,
    toast: {
      id: Date.now(),
      title: `Model refusal${cat}`,
      detail: data?.explanation || modelLabel,
      kind: 'refusal',
    },
  };
}

export function describeProviderRecovered(data) {
  const backP = data?.backTo?.provider || 'default';
  const backM = data?.backTo?.model ? `/${data.backTo.model}` : '';
  return `Recovered: back on ${backP}${backM}`;
}
