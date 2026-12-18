import { expect, test, type Browser, type Page } from '@playwright/test';
import { E2E_SECRET } from '../playwright.config.js';
import type { PuzzleData } from '../src/puzzle.js';
import { WARMUP } from '../src/warmup.js';

async function openAdmin(browser: Browser) {
  const page = await (await browser.newContext()).newPage();
  await page.goto('/admin');
  await page.fill('#secret', E2E_SECRET);
  await page.click('#unlock button');
  await expect(page.locator('#new-storm')).toBeVisible();
  return page;
}

async function inviteUrl(admin: Page, code: string, name: string): Promise<string> {
  const res = await admin.request.post(`/admin/storms/${code}/invites`, {
    headers: { authorization: `Bearer ${E2E_SECRET}` },
    data: { name },
  });
  expect(res.status()).toBe(201);
  return (await res.json()).url;
}

async function joinAs(browser: Browser, admin: Page, code: string, name: string) {
  const page = await (await browser.newContext()).newPage();
  await page.clock.install();
  await page.goto(await inviteUrl(admin, code, name));
  await expect(page.locator('#storm-status')).toHaveText('Waiting for the host to start…');
  expect(new URL(page.url()).search, 'invite is stripped from the address bar').toBe('');
  return page;
}

async function clickSquare(page: Page, square: string) {
  const box = (await page.locator('#board cg-board').boundingBox())!;
  const white = (await page.locator('#turn').getAttribute('data-color')) === 'white';
  const file = square.charCodeAt(0) - 97;
  const rank = Number(square[1]) - 1;
  const size = box.width / 8;
  const col = white ? file : 7 - file;
  const row = white ? 7 - rank : rank;
  await page.mouse.click(box.x + (col + 0.5) * size, box.y + (row + 0.5) * size);
}

async function solve(page: Page, puzzle: PuzzleData) {
  for (let i = 1; i < puzzle.moves.length; i += 2) {
    const uci = puzzle.moves[i];
    await clickSquare(page, uci.slice(0, 2));
    await clickSquare(page, uci.slice(2, 4));
    // Opponent replies after a short delay; the board is locked until then.
    if (i + 2 < puzzle.moves.length) await page.waitForTimeout(500);
  }
}

const standingNames = (page: Page, list: string) => page.locator(`${list} li .name`);

test('admin creates a storm, players join, play live, and resume after reload', async ({ browser }) => {
  const admin = await openAdmin(browser);
  await admin.click('#new-storm');
  await admin.fill('#create input[name=name]', 'E2E storm');
  await admin.locator('#create label', { hasText: '1 min' }).click();
  await admin.click('#create summary');
  await admin.fill('#create input[name=minRating]', '800');
  await admin.fill('#create input[name=maxRating]', '2000');
  await admin.click('#create-submit', { clickCount: 2 });
  await expect(admin.locator('#detail-view')).toBeVisible();
  const list = await admin.request.get('/admin/storms', { headers: { authorization: `Bearer ${E2E_SECRET}` } });
  const storms = await list.json();
  expect(storms, 'double-click creates one storm').toHaveLength(1);
  const { code, url } = storms[0];
  await expect(admin.locator('#detail-pill')).toHaveText('Not started');

  const alice = await joinAs(browser, admin, code, 'Alice');
  const bob = await joinAs(browser, admin, code, 'Bob');
  await expect(alice.locator('#storm-meta')).toHaveText('1:00 on the clock');
  await expect(alice.locator('#warmup-note')).toBeVisible();
  await expect(alice.locator('#turn')).toHaveText('White to move');
  await solve(alice, WARMUP[0]);
  await expect(alice.locator('#turn'), 'solved warm-up moves on to the next').toHaveText('Black to move');
  await expect(standingNames(alice, '#lobby-players')).toHaveText(['Alice', 'Bob']);
  await expect(admin.locator('#players tr')).toHaveCount(2);

  const stranger = await (await browser.newContext()).newPage();
  await stranger.goto(url);
  await expect(stranger.locator('#storm-status')).toHaveText('To join, click Join on the storm post in Slack.');
  await stranger.goto(`${url}?invite=forged.token`);
  await expect(stranger.locator('#storm-status')).toContainText('not valid');

  await admin.click('#post-slack');
  await expect(admin.locator('#toast')).toContainText('SLACK_BOT_TOKEN');

  await admin.selectOption('#countdown', '0');
  await admin.click('#start');
  for (const player of [alice, bob]) {
    await expect(player.locator('#lobby')).toBeHidden();
    await expect(player.locator('#clock')).toHaveText(/^(1:00|0:[0-5]\d)$/);
  }

  const puzzles: PuzzleData[] = await (await alice.request.get(`/api/storms/${code}/puzzles`)).json();
  expect(puzzles[0].rating).toBeGreaterThanOrEqual(800 - 25);
  expect(puzzles.at(-1)!.rating).toBeLessThanOrEqual(2000 + 25);
  await expect(alice.locator('#rating')).toHaveText(String(puzzles[0].rating));
  await solve(alice, puzzles[0]);
  await expect(alice.locator('#solved')).toHaveText('1');
  await expect(alice.locator('#rating')).toHaveText(String(puzzles[1].rating));

  await bob.click('#skip');
  await expect(bob.locator('#skipped')).toHaveText('1');

  await expect(standingNames(bob, '#standings-list')).toHaveText(['Alice', 'Bob']);
  await expect(bob.locator('#standings-list li').first().locator('.pts')).toHaveText('1');
  await expect(admin.locator('#players tr').first()).toContainText('Alice');
  await expect(admin.locator('#players tr').first().locator('td').nth(2)).toHaveText('1');

  await alice.reload();
  await expect(alice.locator('#lobby')).toBeHidden();
  await expect(alice.locator('#solved')).toHaveText('1');
  await expect(alice.locator('#rating')).toHaveText(String(puzzles[1].rating));

  await alice.clock.fastForward('01:01');
  await expect(alice.locator('#results')).toBeVisible();
  await expect(alice.locator('#results-body .big')).toContainText('1');
  await expect(standingNames(alice, '#results-extra')).toHaveText(['Alice', 'Bob']);

  const reviewed = alice.locator('#results-puzzle-list button');
  await expect(reviewed).toHaveCount(2);
  await expect(reviewed.first(), 'outcome survives the reload').toHaveClass('solved');
  await reviewed.first().click();
  await expect(alice.locator('#results')).toBeHidden();
  await expect(alice.locator('#review-title')).toHaveText(`Puzzle 1 · ${puzzles[0].rating} · Solved`);
  await expect(alice.locator('#review-moves li')).toHaveCount(puzzles[0].moves.length - 1);
  await alice.click('#review-next');
  await expect(alice.locator('#review-moves li').first()).toHaveClass(/current/);
  await alice.click('#review-back');
  await expect(alice.locator('#results')).toBeVisible();
});
