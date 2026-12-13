import type { Meta, StoryObj } from '@storybook/angular-vite';
import { CaseStudiesComponent } from './case-studies.component';
import { profileFixture } from '../../../storybook/portfolio-fixtures';

const meta: Meta<CaseStudiesComponent> = {
  title: 'Design System/Organisms/CaseStudies',
  component: CaseStudiesComponent,
  parameters: { layout: 'fullscreen' },
};
export default meta;

type Story = StoryObj<CaseStudiesComponent>;

export const Exito: Story = {
  args: { cases: profileFixture.caseStudies },
};

/** Un solo caso: la tarjeta ocupa su columna sin estirarse. */
export const UnCaso: Story = {
  args: { cases: profileFixture.caseStudies.slice(0, 1) },
};
