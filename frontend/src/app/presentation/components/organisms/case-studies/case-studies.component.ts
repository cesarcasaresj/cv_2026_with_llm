import { Component, inject, input } from '@angular/core';
import type { CaseStudy } from '../../../../core/portfolio/portfolio.types';
import { I18nService } from '../../../../core/i18n/i18n.service';
import { RevealDirective } from '../../../motion/reveal.directive';
import { SectionHeadingComponent } from '../../atoms/section-heading/section-heading.component';

/**
 * Casos destacados (spec.md, HU-30): problema → qué hice → resultado, con cifras cuando las hay.
 * Sin casos en el perfil, la sección no aparece.
 */
@Component({
  imports: [RevealDirective, SectionHeadingComponent],
  selector: 'app-case-studies',
  templateUrl: './case-studies.component.html',
  styleUrl: './case-studies.component.css',
})
export class CaseStudiesComponent {
  protected readonly t = inject(I18nService).t;

  readonly cases = input<CaseStudy[]>([]);
}
