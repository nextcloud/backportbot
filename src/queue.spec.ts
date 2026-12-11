import { beforeEach, describe, expect, test, vi } from 'vitest'

import { Task } from './constants'
import { addChainToQueue } from './queue'
import { backport } from './backport'
import * as github from './githubUtils'

vi.mock('./logUtils', () => ({ debug: vi.fn(), error: vi.fn(), info: vi.fn(), warn: vi.fn() }))
vi.mock('./backport', () => ({ backport: vi.fn() }))
vi.mock('./githubUtils', () => ({
	getAuthToken: vi.fn().mockResolvedValue('token'),
	commentOnPR: vi.fn().mockResolvedValue(undefined),
}))

const tasks = ['stable33', 'stable32', 'stable31'].map(branch => ({ owner: 'nextcloud', repo: 'server', branch, prNumber: 123 } as Task))
const backportedBranches = () => vi.mocked(backport).mock.calls.map(([task]) => task.branch)

describe('addChainToQueue', () => {
	beforeEach(() => {
		vi.clearAllMocks()
	})

	test('backports every branch in order', async () => {
		vi.mocked(backport).mockResolvedValue(true)
		await addChainToQueue(tasks)
		expect(backportedBranches()).toEqual(['stable33', 'stable32', 'stable31'])
		expect(github.commentOnPR).not.toHaveBeenCalled()
	})

	test('stops at the first failure', async () => {
		vi.mocked(backport).mockResolvedValueOnce(true).mockRejectedValueOnce(new Error('boom'))
		await expect(addChainToQueue(tasks)).rejects.toThrow('Backport to stable32 failed')
		expect(backportedBranches()).toEqual(['stable33', 'stable32'])
		expect(vi.mocked(github.commentOnPR).mock.calls[0][2]).toContain('`stable31`')
	})

	test('stops at the first conflict', async () => {
		vi.mocked(backport).mockResolvedValueOnce(false)
		await expect(addChainToQueue(tasks)).rejects.toThrow('Backport to stable33 had conflicts')
		expect(backportedBranches()).toEqual(['stable33'])
		expect(vi.mocked(github.commentOnPR).mock.calls[0][2]).toContain('`stable32`, `stable31`')
	})

	test('does not comment when the last branch fails', async () => {
		vi.mocked(backport).mockRejectedValueOnce(new Error('boom'))
		await expect(addChainToQueue(tasks.slice(0, 1))).rejects.toThrow()
		expect(github.commentOnPR).not.toHaveBeenCalled()
	})
})
