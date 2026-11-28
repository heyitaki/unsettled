import { expect, test, type Page } from '@playwright/test'
import type { PlayerStats } from '../src/model/game'
import type { Board, Resource } from '../src/model/types'
import { seedBoard, UNCLAIMED_ROSTER } from './seed'

/**
 * App Store screenshots, not a test: skipped unless UNSETTLED_STORE_SHOTS names an output folder.
 * Each device plays a four-seat draft on a random board through Best picks, then seeds a mid-game turn.
 */
const OUT = process.env.UNSETTLED_STORE_SHOTS ?? ''
test.skip(!OUT, 'set UNSETTLED_STORE_SHOTS to an output folder')

/** App Store Connect sizes: 1290x2796 is the 6.7-inch iPhone slot, 2732x2048 the 12.9-inch iPad one (landscape, which the desktop layout fills). */
const DEVICES = {
  iphone: { viewport: { width: 430, height: 932 }, isMobile: true, hasTouch: true, deviceScaleFactor: 3 },
  ipad: { viewport: { width: 1366, height: 1024 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 },
}

let device = ''
const shot = (page: Page, name: string) => page.screenshot({ path: `${OUT}/${device}-${name}.png` })
const scrollTo = (page: Page, top: number) => page.evaluate((y) => window.scrollTo({ top: y, behavior: 'instant' }), top)

const stats = (hand: Partial<Record<Resource, number>>, handUnknown = 0, devCards = 0): PlayerStats => ({
  hand: { wood: 0, sheep: 0, wheat: 0, brick: 0, ore: 0, ...hand }, handUnknown, devCards, knights: 0, vpCards: 0,
})

for (const [name, options] of Object.entries(DEVICES)) test.describe(name, () => {
  test.use(options)
  test('store screenshots', async ({ page }) => {
    device = name
    await storeScreenshots(page)
  })
})

async function storeScreenshots(page: Page) {
  test.setTimeout(600_000)
  await page.goto('')
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await seedBoard(page, { players: UNCLAIMED_ROSTER, mePlayerId: 'p1' })
  await page.getByRole('button', { name: 'Edit the board' }).click()
  await page.getByRole('button', { name: 'Randomize', exact: true }).click()
  await page.locator('.phone-build, .tools-panel').getByRole('button', { name: 'Done', exact: true }).click()
  await page.mouse.move(0, 0)

  // Play the draft with each seat's top pick, stopping on Red's second pick.
  const rows = page.locator('.analysis-list .analysis-row-select')
  for (let pick = 0; pick < 8; pick++) {
    if (pick === 7) {
      await expect(rows.first()).toBeVisible({ timeout: 60_000 })
      await page.waitForTimeout(1500)
      await scrollTo(page, 0)
      await shot(page, '1-best-picks')
    }
    await rows.first().click({ timeout: 60_000 })
    await page.getByRole('button', { name: 'Place settlement', exact: true }).click()
  }
  await expect(page.getByRole('heading', { name: 'Draft recap' })).toBeVisible()
  await page.waitForTimeout(8000)
  await scrollTo(page, 0)
  await shot(page, '2-draft-recap')

  // A few turns in: Red has rolled an 8 and holds a full hand; rivals' hands are partly unseen.
  const board: Board = await page.evaluate(() => JSON.parse(localStorage.getItem('unsettled.workspace.v1')!).tabs[0].game.board)
  await seedBoard(page, board, {
    p1: stats({ wood: 2, sheep: 1, wheat: 2, brick: 1, ore: 1 }),
    p2: stats({ wood: 1, wheat: 1 }, 2, 1),
    p3: stats({ sheep: 2, brick: 1 }, 1),
    p4: stats({ wheat: 1, ore: 2 }),
  }, { playerId: 'p1', rolled: 8, devPlayed: false, progressPlayed: { roadBuilding: 0, yearOfPlenty: 0, monopoly: 0 } })
  await expect(page.getByRole('heading', { name: 'Best moves' })).toBeVisible()
  await expect(page.locator('.moves-panel').getByText('Pass', { exact: true })).toBeVisible({ timeout: 60_000 })
  await page.waitForTimeout(1500)
  await scrollTo(page, 0)
  await shot(page, '3-ledger')
  await scrollTo(page, 100_000)
  await shot(page, '4-best-moves')
}
