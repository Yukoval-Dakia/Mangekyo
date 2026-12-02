import { Disclosure as UiDisclosure, type DisclosureProps } from '../ui/Disclosure';

export type { DisclosureProps };

export function Disclosure({ lazy = false, ...props }: DisclosureProps) {
  return <UiDisclosure lazy={lazy} {...props} />;
}
