<template>
	<span
		class="inline-flex items-center justify-center flex-shrink-0 w-7 h-5 rounded border border-gray-300 bg-gray-50 text-xs font-bold leading-none text-gray-700"
		:title="config?.name"
		aria-hidden="true"
		>{{ config?.shortLabel }}</span
	>
</template>

<script setup>
/** Short language symbol (ع, EN, ...) shown next to a locale instead of a country flag. */
defineProps({
	config: { type: Object, default: null },
});
</script>
