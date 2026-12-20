import { Component } from "@angular/core";
@Component({
  selector: "app-root",
  template: `<app-cart></app-cart>
    <h1>{{ title() }}</h1>
    <button (click)="reset()">Reset</button>`,
  styleUrls: ["./app.component.css"],
})
export class AppComponent {
  title(): string {
    return "Shop";
  }
  reset(): void {}
}
