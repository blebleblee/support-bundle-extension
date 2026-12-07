import { defineComponent } from 'vue';
import { useStore } from 'vuex';

export type Translate = (key: string, args?: Record<string, unknown>) => string;

/** For `<script setup>` components. */
export function useTranslation(): Translate {
  const store = useStore();

  return (key, args) => store.getters['i18n/t'](key, args);
}

/** For Options API components — `methods.t` wins over `globalProperties.t`. */
export const i18nMixin = defineComponent({
  methods: {
    t(key: string, args?: Record<string, unknown>): string {
      return this.$store.getters['i18n/t'](key, args);
    },
  },
});
