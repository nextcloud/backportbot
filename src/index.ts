import { createNodeMiddleware } from '@octokit/webhooks'
import { createServer } from 'http'
import { info, error, warn } from 'node:console'
import { Octokit } from '@octokit/rest'

import { addChainToQueue } from './queue.js'
import { ALLOWED_ORGS, CACHE_DIRNAME, COMMAND_PREFIX, LABEL_BACKPORT, PRIVATE_KEY_PATH, ROOT_DIR, SERVE_HOST, SERVE_PORT, TO_SEPARATOR, Task, WEBHOOK_SECRET, WORK_DIRNAME } from './constants.js'
import { extractBranchesFromPayload, extractCommitsFromPayload, isFriendly } from './payloadUtils.js'
import { getApp } from './appUtils.js'
import { Reaction, addPRLabel, addReaction, getAuthToken, getBackportRequestsFromPR, getCommitsForPR, isAllowedBackportAuthorAssociation, isAllowedForcedBackportAuthorAssociation, removePRLabel } from './githubUtils.js'
import { setGlobalGitConfig } from './gitUtils.js'

const app = getApp()

app.webhooks.onError((err) => {
	error(`Error occurred in ${err.event.name}: ${err.message}`)
})

app.webhooks.on(['pull_request.closed'], async ({ payload }) => {
	const installationId = payload?.installation?.id as number
	const owner = payload.repository.owner.login
	const repo = payload.repository.name
	const htmlUrl = payload.pull_request.html_url

	if (ALLOWED_ORGS.includes(owner) === false) {
		info(`Ignoring ${htmlUrl} from ${owner}`)
		return
	}

	const authOctokit = new Octokit({ auth: await getAuthToken(installationId) })

	const author = payload.pull_request?.user?.login || ''
	const prNumber = payload.pull_request?.number
	const prTitle = payload.pull_request?.title || `Backport of PR #${prNumber}`

	// Check if valid PR
	const isMerged = payload?.pull_request?.merged === true
	if (!isMerged) {
		info(`Ignoring closed but unmerged PR ${htmlUrl}`)
		return
	}

	// Check if PR has backport requests
	const comments = await (await getBackportRequestsFromPR(authOctokit, { owner, repo, prNumber: payload.number } as Task)).reverse()
	if (comments.length === 0) {
		info(`Closed PR ${htmlUrl} have no backport requests, skipping`)
		return
	}

	info(`\nReceived merged PR ${htmlUrl}`)
	info(`├ Repo: ${owner}/${repo}`)
	info(`├ Author: ${author}`)

	// We will ignore duplicate requests to the same branch
	const processedBranches = new Set<string>()
	const tasksToProcess: Task[][] = []

	// Process each comment
	for(const { id, body } of comments) {
		try {
			let branches: string[]
			let commits: string[] = []
		
			// Extract the commits and branch from the payload
			try {
				commits = extractCommitsFromPayload(body)
				branches = extractBranchesFromPayload(body)
			} catch {
				// Add a confused reaction to the comment to indicate that we failed to understand it (fire-and-forget)
				addReaction(authOctokit, { owner, repo, commentId: id } as Task, Reaction.CONFUSED).catch(() => {})
				error(`├ Failed to extract commits and branch from payload: \`${body}\``)
				continue
			}

			const newBranches = branches.filter(branch => !processedBranches.has(branch))
			if (newBranches.length === 0) {
				info(`├ Skipping duplicate backport request to \`${branches.join(', ')}\``)
				continue
			}

			const isFullRequest = body.trim().startsWith(COMMAND_PREFIX + TO_SEPARATOR)
			if (isFullRequest) {
				commits = await getCommitsForPR(authOctokit, owner, repo, prNumber)
				info(`├ Full backport request to \`${newBranches.join(', ')}\` with ${commits.length} commits`)
			} else {
				info(`├ Partial backport request to \`${newBranches.join(', ')}\` with ${commits.length} commits`)
			}

			const tasks = newBranches.map(branch => ({
				owner,
				repo,
				branch,
				commits,
				prNumber,
				prTitle,
				commentId: id,
				installationId,
				author,
				isFullRequest,
			} as Task))

			newBranches.forEach(branch => processedBranches.add(branch))
			tasksToProcess.push(tasks)
		} catch (e) {
			error(`├ Failed to handle \`${body}\` request: ${e.message}`)
		}
	}

	// Process the tasks
	const tasks = tasksToProcess.map((chain) => addChainToQueue(chain))
	Promise.allSettled(tasks).then(async results => {
		const hasFailedTasks = results.some(result => result.status === 'rejected')

		// Remove the backport label from the PR if all succeeded
		if (!hasFailedTasks) {
			try {
				await removePRLabel(authOctokit, { owner, repo } as Task, prNumber, LABEL_BACKPORT)
			} catch (e) {
				error(`\nFailed to remove backport label from PR ${htmlUrl}: ${e.message}`)
			}
		}
	})

	info(`├ Total backport requests: ${comments.length}`)
	info(`└ Handled backport requests: ${processedBranches.size}\n`)
})

app.webhooks.on(['issue_comment.created'], async ({ payload }) => {
	const installationId = payload?.installation?.id as number
	const owner = payload.repository.owner.login
	const repo = payload.repository.name
	const htmlUrl = payload.issue.html_url

	if (ALLOWED_ORGS.includes(owner) === false) {
		info(`Ignoring ${htmlUrl} from ${owner}`)
		return
	}

	const commentId = payload?.comment?.id as number
	const body = payload?.comment?.body || ''
	const actor = payload?.comment?.user?.login || ''

	const author = payload.issue?.user?.login || ''
	const prNumber = payload.issue?.number
	const prTitle = payload.issue?.title || `Backport of PR #${prNumber}`

	const authOctokit = new Octokit({ auth: await getAuthToken(installationId) })

	// Ignoring comments on issues that are not PRs
	if (!payload?.issue?.pull_request) {
		return
	}

	// Check if the comment is a backport request
	if (body.trim().startsWith(COMMAND_PREFIX)) {
		// Check if the author is allowed to request a backport
		const commentAuthor = payload?.comment?.user.login
		const authorAssociation = payload?.comment?.author_association
		if (!isAllowedBackportAuthorAssociation(authorAssociation)) {
			info(`Ignoring backport request from unauthorized user: ${commentAuthor}`)
			return
		}

		let branches: string[]
		let commits: string[]

		const isForcedRequest = body.trim().startsWith(COMMAND_PREFIX + '!')
		if (isForcedRequest && !isAllowedForcedBackportAuthorAssociation(authorAssociation)) {
			addReaction(authOctokit, { owner, repo, commentId } as Task, Reaction.THUMBS_DOWN).catch(e => warn(`Failed to add reaction to comment: ${e.message}`))
			info(`Ignoring forced backport request from ${commentAuthor} without write access`)
			return
		}
		const isFullRequest = body.trim().startsWith(isForcedRequest ? COMMAND_PREFIX + '!' + TO_SEPARATOR : COMMAND_PREFIX + TO_SEPARATOR)
		const isClosed = payload.issue?.state === 'closed'
		const isMerged = typeof payload.issue?.pull_request?.merged_at === 'string'

		if (isClosed && !isMerged) {
			// Add a reaction to the comment to indicate that we can't backport (fire-and-forget)
			addReaction(authOctokit, { owner, repo, commentId } as Task, Reaction.THUMBS_DOWN).catch(e => warn(`Failed to add reaction to comment: ${e.message}`))
			error(`Ignoring comment on closed but unmerged PR ${htmlUrl}`)
			return
		}

		// Extract the commits and branch from the payload
		try {
			commits = extractCommitsFromPayload(body)
			branches = extractBranchesFromPayload(body)
		} catch {
			// Add a confused reaction to the comment to indicate that we failed to understand it (fire-and-forget)
			addReaction(authOctokit, { owner, repo, commentId } as Task, Reaction.CONFUSED).catch(() => {})
			error(`Failed to extract commits and branch from payload: \`${body}\` on ${htmlUrl}`)
			return
		}
		if (isFriendly(body)) {
			// Fire-and-forget heart reaction for friendly requests
			addReaction(authOctokit, { owner, repo, commentId } as Task, Reaction.HEART).catch(e => warn(`Could not process friendliness: ${e.message}`))
		}

		// Start processing the request
		try {
			// If we have no commits, and the request did specify some commits
			// then something went wrong.
			// /backport `5e83e97 to stable28` means we backport 5e83e97 to stable28
			// /backport to stable28 means we backport all commits from this PR to stable28
			if (commits.length === 0 && !isFullRequest) {
				throw new Error('No commits found in payload')
			}

			if (isFullRequest) {
				info(`\nReceived full backport request to \`${branches.join(', ')}\``)
				info(`├ Fetching commits from PR ${htmlUrl}...`)
				commits = await getCommitsForPR(authOctokit, owner, repo, prNumber)
			} else {
				info(`\nReceived partial backport request to \`${branches.join(', ')}\``)
			}

			// PR info
			if (isMerged) {
				info(`├ PR is merged, starting backport right away`)
			} else if (isForcedRequest) {
				info(`├ PR is not merged, but force flag is present, starting backport right away`)
			} else {
				info(`├ PR is not merged yet, waiting for merge`)
				// Fire-and-forget eyes reaction to indicate we're waiting
				addReaction(authOctokit, { owner, repo, commentId } as Task, Reaction.EYES).catch(e => warn(`Failed to add reaction to comment: ${e.message}`))
			}

			info(`├ Repo: ${owner}/${repo}`)
			info(`├ Author: ${author}`)
			info(`├ Actor: ${actor}`)
			info(`└ Commits: ${commits.map(commit => commit.slice(0, 8)).join(' ')}\n`)

			const tasks = branches.map(branch => ({
				owner,
				repo,
				branch,
				commits,
				prNumber,
				prTitle,
				commentId,
				installationId,
				author,
				isFullRequest
			} as Task))

			// Add the backport label to the PR
			try {
				await addPRLabel(authOctokit, tasks[0], prNumber, LABEL_BACKPORT)
			} catch (e) {
				error(`Failed to set labels on PR: ${e.message}`)
			}

			// If the PR is already merged, we can start the backport right away
			if (isMerged || isForcedRequest) {
				try {
					await addChainToQueue(tasks)
					// Remove the backport label from the PR on success
					try {
						await removePRLabel(authOctokit, tasks[0], prNumber, LABEL_BACKPORT)
					} catch (e) {
						error(`\nFailed to remove backport label from PR ${htmlUrl}: ${e.message}`)
					}
				} catch {
					// Safely ignore
				}
			}
		} catch (e) {
			// This should really not happen, but if it does, we want to know about it
			if (e instanceof Error) {
				// Fire-and-forget thumbs down reaction to indicate failure
				addReaction(authOctokit, { owner, repo, commentId } as Task, Reaction.THUMBS_DOWN).catch(e => warn(`Failed to add reaction to comment: ${e.message}`))
				error(`Failed to handle backport request: ${e.message}`)
				return
			}
			error('Failed to handle backport request, unknown error')
		}
	}
})

app.octokit.request('/app').then(async ({data}) => {
	if (!data.events.includes('pull_request') || !data.events.includes('issue_comment')) {
		error(`The app is not subscribed to the required events.
You need to subscribe to \`pull_request\` AND \`issue_comment\` events.
Subscribed events: ${data.events}`)
		process.exit(1)
	}

	// Set the global git config
	await setGlobalGitConfig(data.name)

	info(`Listening on ${SERVE_HOST}:${SERVE_PORT}`)
	info(`├ Authenticated as ${data.name}`)
	info(`├ Monitoring events ${data.events.join(', ')}`)
	info(`├ Command prefix: ${COMMAND_PREFIX}`)
	info(`├──────────────────────────────`)
	info(`├ Root directory: ${ROOT_DIR}`)
	info(`├ Cache directory: ${ROOT_DIR}/${CACHE_DIRNAME}`)
	info(`├ Work directory: ${ROOT_DIR}/${WORK_DIRNAME}`)
	info(`├──────────────────────────────`)
	info(`├ Allowed orgs: ${ALLOWED_ORGS.join(', ')}`)
	info(`├ Private key in ${PRIVATE_KEY_PATH}`)
	info(`└ Webhook secret is ${WEBHOOK_SECRET.length} characters long`)

	// Create server
	const middleware = createNodeMiddleware(app.webhooks)
	createServer(async (req, res) => {
		// `middleware` returns `false` when `req` is unhandled (beyond `/api/github`)
		if (await middleware(req, res)) return;

		// Add health check
		if (req.url === '/health') {
			res.writeHead(200, { 'Content-Type': 'text/plain' })
			res.end('OK')
			return
		}

		res.writeHead(404)
		res.end()
	}).listen(SERVE_PORT, SERVE_HOST)
})
