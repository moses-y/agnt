<template>
  <div v-if="tags && tags.length > 0" class="message-metadata">
    <span
      v-for="tag in tags"
      :key="tag"
      class="metadata-tag"
      :class="{ 'is-warning': isWarningTag(tag) }"
    >
      {{ tag }}
    </span>
  </div>
</template>

<script>
const WARNING_TAG_RE = /^(Fallback:|Model fallback|Model refusal)/i;

export default {
  name: 'MessageMetadataTags',
  props: {
    tags: { type: Array, default: () => [] },
  },
  setup() {
    return {
      isWarningTag: (tag) => WARNING_TAG_RE.test(String(tag || '')),
    };
  },
};
</script>

<style scoped>
.message-metadata {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
}

.metadata-tag {
  font-size: 0.7em;
  padding: 4px 12px;
  background: var(--color-darker-1);
  border-radius: 12px;
  color: var(--color-med-navy);
  text-transform: uppercase;
  letter-spacing: 0.05em;
}

.metadata-tag.is-warning {
  background: rgba(var(--orange-rgb), 0.14);
  border: 1px solid rgba(var(--orange-rgb), 0.38);
  color: var(--text-orange);
  font-weight: 600;
  text-transform: none;
  letter-spacing: 0.02em;
}
</style>
