import { Component, Input } from "@angular/core";
@Component({ selector: "app-badge, [appBadge]", template: "<span>{{ count }}</span>" })
export class BadgeComponent {
  @Input() count = 0;
}
