<template>
  <div
    v-if="notice"
    class="model-notice-toast"
    :class="notice.kind"
    role="status"
    aria-live="polite"
  >
    <i
      class="fas"
      :class="notice.kind === 'refusal' ? 'fa-ban' : 'fa-exclamation-triangle'"
      aria-hidden="true"
    ></i>
    <div class="model-notice-toast-body">
      <div class="model-notice-toast-title">{{ notice.title }}</div>
      <div v-if="notice.detail" class="model-notice-toast-detail">{{ notice.detail }}</div>
    </div>
    <button
      type="button"
      class="model-notice-toast-close"
      aria-label="Dismiss notice"
      @click="$emit('dismiss')"
    >
      ×
    </button>
  </div>
</template>

<script>
import { watch, onUnmounted } from 'vue';

export default {
  name: 'ModelNoticeToast',
  props: {
    notice: { type: Object, default: null },
    durationMs: { type: Number, default: 8000 },
  },
  emits: ['dismiss'],
  setup(props, { emit }) {
    let timer = null;
    const clear = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    };
    watch(
      () => props.notice,
      (next) => {
        clear();
        if (next && props.durationMs > 0) {
          timer = setTimeout(() => {
            timer = null;
            emit('dismiss');
          }, props.durationMs);
        }
      },
      { immediate: true },
    );
    onUnmounted(clear);
    return {};
  },
};
</script>

<style scoped>
.model-notice-toast {
  position: fixed;
  top: 56px;
  right: 20px;
  z-index: 950;
  display: flex;
  align-items: flex-start;
  gap: 10px;
  max-width: 380px;
  padding: 10px 14px;
  border-radius: var(--border-radius-md);
  background: var(--color-darker-1);
  border: 1px solid rgba(var(--orange-rgb), 0.45);
  box-shadow: var(--shadow-lg);
  color: var(--text-primary);
  font-size: 12.5px;
  line-height: 1.35;
}

.model-notice-toast.refusal {
  border-color: rgba(var(--red-rgb), 0.5);
}

.model-notice-toast > i {
  margin-top: 2px;
  color: var(--text-orange);
  flex-shrink: 0;
}

.model-notice-toast.refusal > i {
  color: var(--color-red);
}

.model-notice-toast-body {
  flex: 1;
  min-width: 0;
}

.model-notice-toast-title {
  font-weight: 600;
}

.model-notice-toast-detail {
  color: var(--color-text-muted);
  margin-top: 2px;
  word-break: break-word;
}

.model-notice-toast-close {
  background: none;
  border: none;
  color: var(--color-text-muted);
  cursor: pointer;
  font-size: 16px;
  line-height: 1;
  padding: 0 2px;
}

.model-notice-toast-close:hover {
  color: var(--text-primary);
}
</style>
