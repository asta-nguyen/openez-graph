<script lang="ts">
  import Badge from "./Badge.svelte";
  import { format } from "../utils";

  let title = "Panel";

  function open(): void {}
  function close(): void {}
</script>

<Badge label={format(title)} on:click={open} />
<button onclick={() => close()}>Close</button>
