<template>
  <div v-if="mode === 'code' && isCustomOrigin" class="custom-origin-code">
    <p v-if="!showBox" class="helper-text">
      <a href="#" @click.prevent="showBox = true">Paste a Google sign-in code</a>
    </p>
    <div v-else class="google-code-box">
      <input
        id="google-signin-code"
        type="text"
        v-model="code"
        placeholder="Paste one-time sign-in code"
        autocomplete="one-time-code"
        @keyup.enter="submitCode"
        :disabled="isSubmitting"
      />
      <button class="code-submit-btn" @click="submitCode" :disabled="isSubmitting || !code.trim()">
        {{ isSubmitting ? 'Signing in…' : 'Sign in with code' }}
      </button>
      <p v-if="errorText" class="error-text">{{ errorText }}</p>
    </div>
  </div>

  <div v-else-if="mode === 'saved' && canSaveCurrentOrigin" class="origin-registration">
    <p class="origin-label">
      {{ isOriginSaved ? '1-click Google sign-in enabled for' : 'Using AGNT on' }}
      <code>{{ currentOrigin }}</code>
    </p>
    <button class="origin-toggle-btn" @click="toggleOrigin" :disabled="isSaving">
      {{
        isSaving
          ? 'Saving…'
          : isOriginSaved
            ? 'Disable 1-click Google sign-in here'
            : 'Enable 1-click Google sign-in here'
      }}
    </button>
    <p v-if="statusMessage" class="origin-status">{{ statusMessage }}</p>
  </div>
</template>

<script setup>
import { computed, ref, watch } from 'vue';
import { useStore } from 'vuex';
import { isStandardSignInOrigin, isRegisterableOrigin } from '@/utils/signInOrigin.js';

const props = defineProps({
  mode: { type: String, required: true },
  expanded: { type: Boolean, default: false },
});

const emit = defineEmits(['signed-in']);
const store = useStore();

const currentOrigin = typeof window !== 'undefined' ? window.location.origin : '';
const isCustomOrigin = computed(() => Boolean(currentOrigin) && !isStandardSignInOrigin(currentOrigin));
const canSaveCurrentOrigin = computed(() => isCustomOrigin.value && isRegisterableOrigin(currentOrigin));
const isAuthenticated = computed(() => store.getters['userAuth/isAuthenticated']);

const showBox = ref(props.expanded);
const code = ref('');
const isSubmitting = ref(false);
const errorText = ref('');

const isOriginSaved = ref(false);
const isSaving = ref(false);
const statusMessage = ref('');

watch(
  () => props.expanded,
  (val) => {
    if (val) {
      showBox.value = true;
      errorText.value = '';
    }
  },
);

const submitCode = async () => {
  const trimmed = code.value.trim();
  if (!trimmed) return;
  isSubmitting.value = true;
  errorText.value = '';
  try {
    const result = await store.dispatch('userAuth/exchangeGoogleSignInCode', trimmed);
    if (result.success) {
      code.value = '';
      showBox.value = false;
      emit('signed-in');
    } else {
      errorText.value = result.error;
    }
  } catch {
    errorText.value = 'Invalid or expired sign-in code. Please try again.';
  } finally {
    isSubmitting.value = false;
  }
};

const refreshSavedState = async () => {
  if (props.mode !== 'saved' || !isAuthenticated.value || !canSaveCurrentOrigin.value) return;
  const result = await store.dispatch('userAuth/fetchRedirectOrigins');
  if (result.success) {
    isOriginSaved.value = result.origins.some((row) => row.origin === currentOrigin);
  }
};

const toggleOrigin = async () => {
  if (!canSaveCurrentOrigin.value) return;
  isSaving.value = true;
  statusMessage.value = '';
  try {
    const action = isOriginSaved.value ? 'userAuth/deleteRedirectOrigin' : 'userAuth/saveRedirectOrigin';
    const result = await store.dispatch(action, currentOrigin);
    if (result.success) {
      isOriginSaved.value = !isOriginSaved.value;
      statusMessage.value = isOriginSaved.value
        ? 'Saved. Google sign-in will return directly here next time.'
        : 'Removed from saved addresses.';
    } else {
      statusMessage.value = result.error || 'Could not update saved addresses.';
    }
  } finally {
    isSaving.value = false;
  }
};

watch(isAuthenticated, refreshSavedState, { immediate: true });
</script>

<style scoped>
.custom-origin-code {
  width: 100%;
}

.helper-text {
  width: 100%;
  font-size: 11px;
  color: var(--color-text-muted);
  text-align: left;
  margin-top: 4px;
}

.helper-text a {
  color: var(--text-green);
  text-decoration: none;
}

.helper-text a:hover {
  text-decoration: underline;
}

.google-code-box {
  display: flex;
  flex-direction: column;
  gap: 8px;
  width: 100%;
  margin-top: 4px;
}

.google-code-box input {
  width: 100%;
  padding: 10px 12px;
  border: 1px solid var(--terminal-border-color);
  border-radius: 10px;
  background: var(--color-darker-0);
  color: var(--color-text);
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 13px;
}

.code-submit-btn {
  width: 100%;
  padding: 10px 16px;
  border-radius: 999px;
  border: none;
  background: var(--color-green);
  color: var(--text-on-fill);
  font-weight: 600;
  font-size: 13px;
  cursor: pointer;
}

.code-submit-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.error-text {
  margin: 0;
  font-size: 12px;
  color: var(--color-red);
}

.origin-registration {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  padding: 12px 14px;
  margin: 4px 0;
  border: 1px solid var(--terminal-border-color);
  border-radius: 12px;
  width: 100%;
}

.origin-label {
  margin: 0;
  font-size: 12px;
  color: var(--color-text-muted);
  word-break: break-all;
}

.origin-label code {
  color: var(--color-text);
}

.origin-toggle-btn {
  background: transparent;
  padding: 6px 14px;
  color: var(--text-green);
  border: 1px solid rgba(var(--green-rgb), 0.35);
  border-radius: 999px;
  font-weight: 600;
  font-size: 12px;
  cursor: pointer;
}

.origin-status {
  margin: 0;
  font-size: 11px;
  color: var(--color-text-muted);
}
</style>
