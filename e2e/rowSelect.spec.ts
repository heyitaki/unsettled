import { expect, test, type Locator } from '@playwright/test'
import { adjustHand } from '../src/model/game'
import { recordRoll, setActivePlayer } from '../src/model/turn'
import { finishedDraft } from '../src/ui/__tests__/finishedDraft'
import { seedBoard } from './seed'

/**
 * Clicks a row in the gap a slow machine leaves between a hover's board marks
 * being drawn and React running that render's effects. A pointer click can
 * land there whenever the page is busy, and Playwright's own click did on CI.
 */
async function clickBetweenHoverPaintAndEffects(button: Locator) {
  await button.evaluate((target) => new Promise<void>((resolve) => {
    const observer = new MutationObserver(() => {
      observer.disconnect()
      const init = { bubbles: true, cancelable: true, view: window }
      for (const type of ['mousedown', 'mouseup', 'click']) target.dispatchEvent(new MouseEvent(type, init))
      resolve()
    })
    observer.observe(document.querySelector('.board-canvas')!, { subtree: true, childList: true, attributes: true })
    target.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, relatedTarget: document.body }))
  }))
}

test('a Best picks row clicked right after its hover paints stays selected', async ({ page }) => {
  await page.goto('')
  const { board } = finishedDraft(0)
  await seedBoard(page, { ...board, buildings: board.buildings.slice(0, -1) })
  const row = page.locator('.analysis-row').first()
  await clickBetweenHoverPaintAndEffects(row.locator('.analysis-row-select'))
  await expect(row.getByRole('button', { name: 'Place settlement' })).toBeVisible()
})

test('a Best moves row clicked right after its hover paints stays selected', async ({ page }) => {
  await page.goto('')
  const draft = finishedDraft(0)
  const me = draft.board.mePlayerId!
  const rolled = recordRoll(setActivePlayer(draft, me), 8, {})
  const game = adjustHand(adjustHand(rolled, me, 'ore', 3), me, 'wheat', 2)
  await seedBoard(page, game.board, game.stats, game.turn)
  const row = page.locator('.analysis-row:has(.move-spot)').first()
  const button = row.locator('.analysis-row-select')

  // The first hover can close the gap, so let the city preview appear and clear once.
  const preview = page.locator('.board-canvas [filter="url(#piece-highlight)"]')
  for (const type of ['mouseover', 'mouseout']) {
    await button.evaluate((target, type) => {
      target.dispatchEvent(new MouseEvent(type, { bubbles: true, relatedTarget: document.body }))
    }, type)
    await expect(preview).toHaveCount(type === 'mouseover' ? 1 : 0)
  }

  await clickBetweenHoverPaintAndEffects(button)
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  await expect(row).toContainClass('current')
  await expect(row.getByRole('button', { name: 'Clear' })).toBeVisible()
})
