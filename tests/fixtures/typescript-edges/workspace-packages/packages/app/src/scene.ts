import { mutate } from "@demo/core";
import { format } from "@demo/core/format";
import { legacyHelper } from "legacy-utils";
import { dupHelper } from "dup-name";
import { externalThing } from "external-package";

export class Scene {
  mutate(value: number): number {
    // A bare call inside a class method never names the method itself.
    return mutate(value);
  }

  render(value: number): string {
    return format(this.mutate(value));
  }
}

export function useAll(): number {
  externalThing();
  dupHelper();
  return legacyHelper();
}
