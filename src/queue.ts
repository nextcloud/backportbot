import PQueue from 'p-queue'
import { Octokit } from '@octokit/rest'
import { Task } from './constants.js'
import { backport } from './backport.js'
import { error, info } from './logUtils.js'
import { commentOnPR, getAuthToken } from './githubUtils.js'
import { getChainStoppedCommentBody } from './nextcloudUtils.js'

let queue: PQueue

export async function addToQueue(task: Task): Promise<boolean> {
	if (!queue) {
		queue = new PQueue({ concurrency: 1 })
	}

	try {
		return await queue.add(() => backport(task)) as boolean
	} catch(e) {
		error(task, e instanceof Error ? e.message : String(e))
		throw e
	}
}

/**
 * Backports to each branch in order, stopping at the first failure or conflict:
 * older branches would most likely fail the same way.
 * @throws if the chain was stopped
 */
export async function addChainToQueue(tasks: Task[]): Promise<void> {
	for (const [index, task] of tasks.entries()) {
		let reason: string
		try {
			if (await addToQueue(task)) {
				continue
			}
			reason = 'had conflicts'
		} catch {
			reason = 'failed'
		}

		const skipped = tasks.slice(index + 1).map(({ branch }) => branch)
		if (skipped.length > 0) {
			info(task, `Stopping, skipping backports to ${skipped.join(', ')}`)
			try {
				const octokit = new Octokit({ auth: await getAuthToken(task.installationId) })
				await commentOnPR(octokit, task, getChainStoppedCommentBody(task.branch, reason, skipped))
			} catch (e) {
				error(task, `Failed to comment skipped backports on PR: ${e instanceof Error ? e.message : e}`)
			}
		}
		throw new Error(`Backport to ${task.branch} ${reason}`)
	}
}
