<template>
  <section class="profile-memory-section">
    <div class="profile-header">
      <div class="profile-title-wrap">
        <h3 class="profile-heading">
          <i class="fas fa-thumbtack"></i> Always-On Profile
        </h3>
        <span class="profile-subtitle">
          Standing rules and durable facts injected into every new chat.
        </span>
      </div>
      <div class="profile-header-actions">
        <span class="profile-budget">
          {{ profileMeta.promptChars }} / {{ profileMeta.maxChars }} chars
        </span>
        <button type="button" class="profile-add-btn" @click="toggleAddForm">
          <i :class="showAddForm ? 'fas fa-times' : 'fas fa-plus'"></i>
          {{ showAddForm ? 'Cancel' : 'Add Entry' }}
        </button>
      </div>
    </div>

    <form v-if="showAddForm" class="profile-form" @submit.prevent="submitNew">
      <div class="profile-form-row">
        <select v-model="draft.kind" class="profile-input profile-select" aria-label="Entry kind">
          <option value="rule">Standing Rule</option>
          <option value="fact">Basic Fact</option>
        </select>
        <select v-model="draft.category" class="profile-input profile-select" aria-label="Category">
          <option value="rule">Rule</option>
          <option value="identity">Identity</option>
          <option value="account">Account</option>
          <option value="person">Person</option>
          <option value="device">Device</option>
          <option value="workspace">Workspace</option>
          <option value="preference">Preference</option>
          <option value="general">General</option>
        </select>
        <input
          v-model="draft.slotKey"
          type="text"
          class="profile-input profile-slot"
          placeholder="Optional slot key (e.g. rule:form_name)"
          aria-label="Slot key"
        />
      </div>
      <textarea
        v-model="draft.content"
        class="profile-input profile-textarea"
        rows="2"
        maxlength="500"
        placeholder="Concise rule or durable fact..."
        required
      ></textarea>
      <div class="profile-form-footer">
        <span v-if="formError" class="profile-error">{{ formError }}</span>
        <button type="submit" class="profile-save-btn" :disabled="saving || !draft.content.trim()">
          {{ saving ? 'Saving...' : 'Save to Profile' }}
        </button>
      </div>
    </form>

    <div v-if="items.length === 0 && !showAddForm" class="profile-empty">
      No always-on rules or facts saved yet. Add entries you never want to repeat across chats.
    </div>

    <div v-else class="profile-groups">
      <div v-for="group in groups" :key="group.kind" class="profile-group">
        <div class="profile-group-title">
          <i :class="group.icon"></i>
          <span>{{ group.label }}</span>
          <span class="profile-group-count">{{ group.items.length }}</span>
        </div>
        <div v-if="group.items.length === 0" class="profile-group-empty">
          None added.
        </div>
        <ul v-else class="profile-list">
          <li v-for="item in group.items" :key="item.id" class="profile-item">
            <template v-if="editingId === item.id">
              <div class="profile-edit-wrap">
                <div class="profile-form-row">
                  <select v-model="editForm.kind" class="profile-input profile-select">
                    <option value="rule">Standing Rule</option>
                    <option value="fact">Basic Fact</option>
                  </select>
                  <select v-model="editForm.category" class="profile-input profile-select">
                    <option value="rule">Rule</option>
                    <option value="identity">Identity</option>
                    <option value="account">Account</option>
                    <option value="person">Person</option>
                    <option value="device">Device</option>
                    <option value="workspace">Workspace</option>
                    <option value="preference">Preference</option>
                    <option value="general">General</option>
                  </select>
                  <input
                    v-model="editForm.slotKey"
                    type="text"
                    class="profile-input profile-slot"
                    placeholder="Slot key"
                  />
                </div>
                <textarea
                  v-model="editForm.content"
                  class="profile-input profile-textarea"
                  rows="2"
                  maxlength="500"
                ></textarea>
                <div class="profile-item-actions">
                  <button type="button" class="profile-icon-btn" @click="cancelEdit">Cancel</button>
                  <button
                    type="button"
                    class="profile-save-btn"
                    :disabled="saving || !editForm.content.trim()"
                    @click="saveEdit(item.id)"
                  >
                    Save
                  </button>
                </div>
              </div>
            </template>
            <template v-else>
              <div class="profile-item-body">
                <div class="profile-item-meta">
                  <span class="profile-badge" :class="'kind-' + item.kind">{{ item.category }}</span>
                  <span v-if="item.slotKey" class="profile-slot-badge">{{ item.slotKey }}</span>
                </div>
                <p class="profile-item-content">{{ item.content }}</p>
              </div>
              <div class="profile-item-actions">
                <button
                  type="button"
                  class="profile-icon-btn"
                  title="Edit entry"
                  @click="startEdit(item)"
                >
                  <i class="fas fa-pen"></i>
                </button>
                <button
                  type="button"
                  class="profile-icon-btn danger"
                  title="Delete entry"
                  @click="removeItem(item.id)"
                >
                  <i class="fas fa-trash"></i>
                </button>
              </div>
            </template>
          </li>
        </ul>
      </div>
    </div>
  </section>
</template>

<script setup>
import { ref, computed, onMounted } from 'vue';
import { useStore } from 'vuex';

const store = useStore();
const showAddForm = ref(false);
const saving = ref(false);
const formError = ref('');
const editingId = ref(null);

const draft = ref({ kind: 'rule', category: 'rule', slotKey: '', content: '' });
const editForm = ref({ kind: 'rule', category: 'rule', slotKey: '', content: '' });

const items = computed(() => store.getters['memory/profileItems'] || []);
const profileMeta = computed(() => store.getters['memory/profileMeta'] || { promptChars: 0, maxChars: 4000 });

const groups = computed(() => [
  {
    kind: 'rule',
    label: 'Standing Rules',
    icon: 'fas fa-gavel',
    items: items.value.filter((i) => i.kind === 'rule'),
  },
  {
    kind: 'fact',
    label: 'Basic Facts',
    icon: 'fas fa-id-card',
    items: items.value.filter((i) => i.kind !== 'rule'),
  },
]);

onMounted(() => {
  store.dispatch('memory/fetchProfileMemory');
});

function toggleAddForm() {
  showAddForm.value = !showAddForm.value;
  formError.value = '';
}

async function submitNew() {
  if (!draft.value.content.trim() || saving.value) return;
  saving.value = true;
  formError.value = '';
  try {
    await store.dispatch('memory/addProfileMemory', {
      kind: draft.value.kind,
      category: draft.value.category,
      slotKey: draft.value.slotKey.trim() || null,
      content: draft.value.content.trim(),
    });
    draft.value = { kind: draft.value.kind, category: draft.value.category, slotKey: '', content: '' };
    showAddForm.value = false;
  } catch (err) {
    formError.value = err?.message || 'Failed to save entry.';
  } finally {
    saving.value = false;
  }
}

function startEdit(item) {
  editingId.value = item.id;
  editForm.value = {
    kind: item.kind,
    category: item.category || (item.kind === 'rule' ? 'rule' : 'general'),
    slotKey: item.slotKey || '',
    content: item.content,
  };
}

function cancelEdit() {
  editingId.value = null;
}

async function saveEdit(id) {
  if (!editForm.value.content.trim() || saving.value) return;
  saving.value = true;
  try {
    await store.dispatch('memory/updateProfileMemory', {
      id,
      kind: editForm.value.kind,
      category: editForm.value.category,
      slotKey: editForm.value.slotKey.trim() || null,
      content: editForm.value.content.trim(),
    });
    editingId.value = null;
  } finally {
    saving.value = false;
  }
}

async function removeItem(id) {
  await store.dispatch('memory/deleteProfileMemory', id);
}
</script>

<style scoped>
.profile-memory-section {
  background: var(--color-darker-0);
  border: 1px solid var(--terminal-border-color);
  border-radius: 10px;
  padding: 16px;
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.profile-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}
.profile-heading {
  margin: 0;
  font-size: 14px;
  font-weight: 600;
  color: var(--color-text);
  display: flex;
  align-items: center;
  gap: 8px;
}
.profile-subtitle {
  display: block;
  margin-top: 3px;
  font-size: 12px;
  color: var(--color-text-muted);
}
.profile-header-actions {
  display: flex;
  align-items: center;
  gap: 10px;
}
.profile-budget {
  font-size: 11px;
  color: var(--color-text-muted);
  background: var(--color-darker-0);
  padding: 4px 8px;
  border-radius: 6px;
}
.profile-add-btn,
.profile-save-btn {
  background: var(--color-primary);
  color: var(--text-on-fill);
  border: none;
  border-radius: 6px;
  padding: 6px 12px;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.profile-save-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
.profile-form {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px;
  background: var(--color-darker-0);
  border-radius: 8px;
}
.profile-form-row {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
}
.profile-input {
  background: var(--color-darker-0);
  color: var(--color-text);
  border: 1px solid var(--terminal-border-color);
  border-radius: 6px;
  padding: 6px 8px;
  font-size: 12px;
  font-family: inherit;
}
.profile-select {
  min-width: 120px;
}
.profile-slot {
  flex: 1;
  min-width: 180px;
}
.profile-textarea {
  width: 100%;
  resize: vertical;
  box-sizing: border-box;
}
.profile-form-footer {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 10px;
}
.profile-error {
  color: var(--color-red);
  font-size: 12px;
  margin-right: auto;
}
.profile-empty,
.profile-group-empty {
  font-size: 12px;
  color: var(--color-text-muted);
  padding: 8px 4px;
}
.profile-groups {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(300px, 1fr));
  gap: 14px;
}
.profile-group {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.profile-group-title {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  font-weight: 600;
  color: var(--color-text-muted);
  text-transform: uppercase;
  letter-spacing: 0.4px;
}
.profile-group-count {
  background: var(--color-darker-0);
  padding: 1px 6px;
  border-radius: 10px;
  font-size: 11px;
}
.profile-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.profile-item {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
  padding: 10px 12px;
  background: var(--color-darker-0);
  border: 1px solid var(--terminal-border-color);
  border-radius: 8px;
}
.profile-item-body {
  flex: 1;
  min-width: 0;
}
.profile-item-meta {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-bottom: 4px;
}
.profile-badge {
  font-size: 10px;
  text-transform: uppercase;
  padding: 2px 6px;
  border-radius: 4px;
  background: var(--color-darker-0);
  color: var(--status-blue-text);
}
.profile-badge.kind-rule {
  color: var(--status-green-text);
}
.profile-slot-badge {
  font-size: 10px;
  color: var(--color-text-muted);
}
.profile-item-content {
  margin: 0;
  font-size: 13px;
  line-height: 1.45;
  color: var(--color-text);
  word-break: break-word;
}
.profile-item-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}
.profile-icon-btn {
  background: transparent;
  border: 1px solid var(--terminal-border-color);
  color: var(--color-text-muted);
  border-radius: 5px;
  padding: 4px 7px;
  font-size: 11px;
  cursor: pointer;
}
.profile-icon-btn:hover {
  color: var(--color-text);
  border-color: var(--color-primary);
}
.profile-icon-btn.danger:hover {
  color: var(--color-red);
  border-color: var(--color-red);
}
.profile-edit-wrap {
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
</style>
