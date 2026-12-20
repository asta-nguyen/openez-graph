<script context="module" lang="ts">
  export function clamp(value: number): number {
    return Math.max(0, value);
  }
</script>

<script lang="ts">
  import { slugify } from "../utils";

  let count = 0;

  function increment(): void {
    count = clamp(count + 1);
    slugify(String(count));
  }
</script>

<!-- <script>function ghost() {}</script> -->
<button on:click={increment}>taucount {count}</button>
