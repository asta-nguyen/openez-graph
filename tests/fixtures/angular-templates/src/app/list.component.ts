import { Component, inject } from "@angular/core";
import { CartService } from "./cart.service";
@Component({
  selector: "app-list",
  template: `<li *ngFor="let cart of carts">{{ cart.total() }}</li>`,
})
export class ListComponent {
  readonly cart = inject(CartService);
  carts: CartService[] = [];
}
