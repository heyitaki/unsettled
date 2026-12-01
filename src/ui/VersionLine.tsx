import { useOtaStatus } from '../native/otaStatus'

// ponytail: TestFlight installs get this link too (they update from the TestFlight app), since no plugin reports
// the install source to JS. A native check would let each install get its own link.
const APP_STORE_URL = 'https://apps.apple.com/app/id6834086821'

/** The iOS app's running bundle label, one centred line at the foot of both Maps surfaces; the website build renders nothing. */
export function VersionLine() {
  const { bundleVersion, storeUpdate } = useOtaStatus()
  if (import.meta.env.MODE !== 'native' || (bundleVersion === null && !storeUpdate)) return null
  return (
    <p className="version-line">
      {bundleVersion !== null && `Version ${bundleVersion}`}
      {bundleVersion !== null && storeUpdate && ' · '}
      {storeUpdate && <a href={APP_STORE_URL}>Update in the App Store</a>}
    </p>
  )
}
