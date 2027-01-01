<template>
  <!-- System-initiated follow-up trigger (async tool / goal report).
       Stored as a user-role turn for prompt-cache fidelity, rendered as a
       slim centered status pill rather than a typed user bubble. -->
  <div class="system-followup-row">
    <div class="system-followup-pill" :class="`status-${info.status}`" data-testid="system-followup-pill">
      <span class="sfp-icon" aria-hidden="true"><i :class="icon"></i></span>
      <span class="sfp-label">{{ info.label }}</span>
      <span v-if="info.detail" class="sfp-detail">· {{ info.detail }}</span>
    </div>
  </div>
</template>

<script setup>
import { computed } from 'vue';

const props = defineProps({
  info: { type: Object, required: true },
});

const icon = computed(() => {
  if (props.info.status === 'problem') return 'fas fa-exclamation-circle';
  if (props.info.status === 'progress') return 'fas fa-sync-alt';
  return 'fas fa-check-circle';
});
</script>

<style scoped>
.system-followup-row {
  display: flex;
  justify-content: center;
  width: 100%;
  margin: 4px 0;
}
.system-followup-pill {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  max-width: 100%;
  padding: 4px 12px 4px 8px;
  border: 1px solid var(--terminal-border-color);
  border-radius: 999px;
  background: transparent;
  color: var(--color-text);
  font-size: 12.5px;
}
.sfp-icon {
  flex: 0 0 20px;
  width: 20px;
  height: 20px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: 50%;
  font-size: 10px;
  background: rgba(var(--primary-rgb), 0.12);
  color: var(--color-primary);
}
.status-done .sfp-icon {
  background: rgba(var(--green-rgb), 0.14);
  color: var(--text-green);
}
.status-problem .sfp-icon {
  background: rgba(var(--red-rgb), 0.12);
  color: var(--color-red);
}
.sfp-label {
  font-weight: 500;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.sfp-detail {
  color: var(--text-secondary);
  white-space: nowrap;
}
</style>
