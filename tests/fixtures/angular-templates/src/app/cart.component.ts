import { Component, inject } from "@angular/core";
import { CartService } from "./cart.service";
@Component({ selector: "app-cart", templateUrl: "./cart.component.html" })
export class CartComponent {
  private readonly other = inject(CartService);
  constructor(private cart: CartService) {}
  isEmpty(): boolean {
    return true;
  }
  count(): number {
    return 0;
  }
  addItem(id: string): void {
    this.cart.add(id);
    this.other.total();
  }
}
