import { ref } from 'vue';

/**
 * Dialog choices remembered while the page stays open, never persisted: reopening the dialog keeps
 * them, a reload resets them.
 */
export const sessionSupportconfig = ref(false);
