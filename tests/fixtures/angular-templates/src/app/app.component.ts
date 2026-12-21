import { Component } from "@angular/core";
import { CartService } from "./cart.service";
@Component({
  selector: "app-root",
  template: `<app-cart></app-cart>
    <h1>{{ title() }}</h1>
    <button (click)="reset()">Reset</button>
    <button (click)="cart?.clear()">Clear</button>`,
  styleUrls: ["./app.component.css"],
})
export class AppComponent {
  constructor(private cart: CartService) {}
  title(): string {
    return "Shop";
  }
  reset(): void {}
}
