import type { SVGProps } from 'react'
import { iconArtwork } from './icons'

/**
 * Inline SVG icon using opencode's artwork. `name` keeps the panel's existing
 * icon names; `icons.ts` maps them to the opencode catalog.
 */
export function Icon({
  name,
  className = '',
  ...props
}: { name: string } & Omit<SVGProps<SVGSVGElement>, 'name'>) {
  const artwork = iconArtwork[name] ?? iconArtwork.info ?? { viewBox: '0 0 16 16', body: '' }
  return (
    <svg
      className={`oc-icon ${className}`.trim()}
      viewBox={artwork.viewBox}
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
      focusable="false"
      {...props}
      dangerouslySetInnerHTML={{ __html: artwork.body }}
    />
  )
}
