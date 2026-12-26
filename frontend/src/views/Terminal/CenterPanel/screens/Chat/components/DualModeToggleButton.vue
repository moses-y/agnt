<template>
  <Tooltip :text="dualModeTooltip" width="auto">
    <button
      @click="toggleDualMode"
      class="chat-dual-button"
      :class="{ 'is-active': dualModeEnabled }"
      type="button"
      :aria-pressed="dualModeEnabled ? 'true' : 'false'"
      aria-label="Toggle Dual cross-family mode"
    >
      <i class="fas fa-code-branch"></i>
      <span class="chat-btn-label">{{ dualModeEnabled ? 'Dual: On' : 'Dual' }}</span>
      <span v-if="dualModeEnabled" class="chat-dual-dot" aria-hidden="true"></span>
    </button>
  </Tooltip>
</template>

<script>
import { computed } from 'vue';
import { useStore } from 'vuex';
import Tooltip from '@/views/Terminal/_components/Tooltip.vue';

export default {
  name: 'DualModeToggleButton',
  components: { Tooltip },
  props: {
    effectiveModelLabel: { type: String, default: '' },
  },
  setup(props) {
    const store = useStore();
    const dualModeEnabled = computed(() => Boolean(store.state.chat?.dualMode));
    const dualModeTooltip = computed(() => {
      const current = props.effectiveModelLabel || 'current model';
      return dualModeEnabled.value
        ? `Dual mode ON — runs blind on ${current} + opposite configured model family, then synthesizes`
        : 'Dual mode (off) — run your prompt blind on two model families and synthesize';
    });
    const toggleDualMode = () => {
      store.commit('chat/TOGGLE_DUAL_MODE');
    };
    return { dualModeEnabled, dualModeTooltip, toggleDualMode };
  },
};
</script>

<style scoped>
.chat-dual-button {
  width: auto;
  min-width: 36px;
  height: 36px;
  padding: 0 12px 0 10px;
  border-radius: 18px;
  border: 1px solid transparent;
  background: var(--color-darker-2);
  color: var(--color-light-med-navy);
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  transition: all 0.2s;
  margin-left: 8px;
  flex-shrink: 0;
  font-family: inherit;
  font-size: 11px;
  letter-spacing: 0.3px;
}
.chat-dual-button:hover:not(:disabled) {
  background: var(--color-darker-0);
  color: var(--color-primary);
  transform: scale(1.05);
}
.chat-dual-button.is-active,
.chat-dual-button.is-active:hover:not(:disabled) {
  color: var(--color-primary);
  border-color: var(--color-primary);
}
.chat-btn-label {
  white-space: nowrap;
}
.chat-dual-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--color-primary);
  display: inline-block;
  flex-shrink: 0;
}
@container composer (max-width: 900px) {
  .chat-btn-label {
    display: none;
  }
  .chat-dual-button {
    width: 36px;
    padding: 0;
  }
}
</style>
