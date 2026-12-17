import { expect, test, type Browser, type Page } from '@playwright/test';
import { E2E_SECRET } from '../playwright.config.js';
import type { PuzzleData } from '../src/puzzle.js';

async function openAdmin(browser: Browser) {
  const page = await (await browser.newContext()).newPage();
  await page.goto('/admin');
  await page.fill('#secret', E2E_SECRET);
  await page.click('#unlock button');
  await expect(page.locator('#create')).toBeVisible();
  return page;
}

async function joinAs(browser: Browser, url: string, name: string) {
  const page = await (await browser.newContext()).newPage();
  await page.clock.install();
  await page.goto(url);
  await page.fill('#join-name', name);
  await page.click('#join-form button');
  await expect(page.locator('#join-form')).toBeHidden();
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
  await admin.fill('#create input[name=name]', 'E2E storm');
  await admin.fill('#create input[name=count]', '20');
  await admin.fill('#create input[name=clock]', '1:00');
  await admin.click('#create button[type=submit]');
  await expect(admin.locator('#detail')).toBeVisible();
  await expect(admin.locator('#detail-status')).toHaveText('Waiting for you to start');
  const url = (await admin.locator('#open').getAttribute('href'))!;
  const code = url.split('/s/')[1];

  const alice = await joinAs(browser, url, 'Alice');
  const bob = await joinAs(browser, url, 'Bob');
  await expect(alice.locator('#storm-meta')).toHaveText('1:00 on the clock');
  await expect(alice.locator('#storm-status')).toHaveText('Waiting for the host to start…');
  await expect(standingNames(alice, '#lobby-players')).toHaveText(['Alice', 'Bob']);
  await expect(admin.locator('#players tr')).toHaveCount(2);

  const carol = await (await browser.newContext()).newPage();
  await carol.goto(url);
  await carol.fill('#join-name', 'alice');
  await carol.click('#join-form button');
  await expect(carol.locator('#join-error')).toContainText('already playing');

  await admin.fill('#countdown', '0');
  await admin.click('#start');
  for (const player of [alice, bob]) {
    await expect(player.locator('#lobby')).toBeHidden();
    await expect(player.locator('#clock')).toHaveText(/^(1:00|0:[0-5]\d)$/);
  }

  const puzzles: PuzzleData[] = await (await alice.request.get(`/api/storms/${code}/puzzles`)).json();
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
});
