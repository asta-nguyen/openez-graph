import { Injectable } from "@angular/core";
@Injectable({ providedIn: "root" })
export class CartService {
  add(id: string): void {}
  total(): number {
    return 0;
  }
  clear(): void {}
}
