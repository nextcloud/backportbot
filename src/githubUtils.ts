import { Octokit } from '@octokit/rest'
import { info, warn } from 'node:console'
import { getApp } from './appUtils'
import { AuthResponse, COMMAND_PREFIX, PRChanges, Task } from './constants'
import { IssueComment, Milestone } from '@octokit/webhooks-types'

// Users allowed to request backports through PR comments.
//
// CONTRIBUTOR is intentionally included for users who have previously
// contributed commits to the repository, even if they do not currently
// have repository write access. Backport PRs still go thru normal
// approval/merge process once created.
const BACKPORT_REQUEST_ASSOCIATIONS = new Set([
	'OWNER',
	'MEMBER',
	'COLLABORATOR',
	'CONTRIBUTOR',
])

export const isAllowedBackportAuthorAssociation = (authorAssociation?: string): boolean => {
	return authorAssociation !== undefined &&
		BACKPORT_REQUEST_ASSOCIATIONS.has(authorAssociation)
}

// Forced requests backport pull requests that are not merged yet,
// so they need write access to the repository.
const FORCED_BACKPORT_REQUEST_ASSOCIATIONS = new Set([
	'OWNER',
	'MEMBER',
	'COLLABORATOR',
])

export const isAllowedForcedBackportAuthorAssociation = (authorAssociation?: string): boolean => {
	return authorAssociation !== undefined &&
		FORCED_BACKPORT_REQUEST_ASSOCIATIONS.has(authorAssociation)
}

export enum Reaction {
	THUMBS_UP = '+1',
	THUMBS_DOWN = '-1',
	LAUGH = 'laugh',
	CONFUSED = 'confused',
	HEART = 'heart',
	HOORAY = 'hooray',
	ROCKET = 'rocket',
	EYES = 'eyes',
}

export const getAuthToken = async (installationId: number): Promise<string> => {
	const app = getApp()
	const { token } = await app.octokit.auth({ type: 'installation', installationId }) as AuthResponse
	return token
}

const MAX_PR_COMMITS = 250

export const getCommitsForPR = async (octokit: Octokit, owner: string, repo: string, pr: number): Promise<string[]> => {
	const commits = await octokit.paginate(octokit.rest.pulls.listCommits, {
		owner,
		repo,
		pull_number: pr,
		per_page: 100,
	})
	// GitHub lists at most 250 commits of a pull request
	if (commits.length >= MAX_PR_COMMITS) {
		throw new Error(`Pull request has ${MAX_PR_COMMITS} commits or more, GitHub does not list them all`)
	}
	// Filter out merge commits
	const prCommits = commits.filter(commit => (commit.parents || []).length <= 1)

	const { data: pull } = await octokit.rest.pulls.get({ owner, repo, pull_number: pr })
	if (!pull.merged_at || !pull.merge_commit_sha) {
		return prCommits.map(commit => commit.sha)
	}
	return getLandedCommits(octokit, owner, repo, pr, pull.merge_commit_sha, prCommits)
}

const firstLine = (message: string) => message.split('\n')[0].trim()
const sortedSubjects = (commits: { commit: { message: string } }[]) => commits.map(commit => firstLine(commit.commit.message)).sort()

/**
 * Squash and rebase merges create new commits on the base branch.
 * The original commits are based on an older base branch and can
 * conflict where the landed ones don't. Use the landed commits when
 * the merge method is certain, else keep the original commits.
 */
const getLandedCommits = async (octokit: Octokit, owner: string, repo: string, pr: number, mergeSha: string, prCommits: { sha: string, commit: { message: string } }[]): Promise<string[]> => {
	const { data: mergeCommit } = await octokit.rest.git.getCommit({ owner, repo, commit_sha: mergeSha })
	if (mergeCommit.parents.length > 1) {
		info(`├ PR #${pr} was merged with a merge commit, using its commits`)
		return prCommits.map(commit => commit.sha)
	}
	if (prCommits.length <= 1) {
		info(`├ PR #${pr} landed as ${mergeSha.slice(0, 8)}`)
		return [mergeSha]
	}

	// Rebase merge: the last commits of the base branch carry the same subjects
	let listed = 0
	const landed = await octokit.paginate(
		octokit.rest.repos.listCommits,
		{ owner, repo, sha: mergeSha, per_page: Math.min(prCommits.length, 100) },
		(response, done) => {
			listed += response.data.length
			if (listed >= prCommits.length) {
				done()
			}
			return response.data
		},
	)
	const rebased = landed.slice(0, prCommits.length).reverse()
	if (sortedSubjects(rebased).join('\n') === sortedSubjects(prCommits).join('\n')) {
		info(`├ PR #${pr} was rebase merged, using the rebased commits`)
		return rebased.map(commit => commit.sha)
	}

	// Squash merge: GitHub adds the pull request number to the subject
	if (firstLine(mergeCommit.message).endsWith(`(#${pr})`)) {
		info(`├ PR #${pr} was squash merged, using ${mergeSha.slice(0, 8)}`)
		return [mergeSha]
	}

	warn(`├ PR #${pr} merge method unknown, using its original commits`)
	return prCommits.map(commit => commit.sha)
}

export const addReaction = async (octokit: Octokit, task: Task, reaction: Reaction): Promise<void> => {
	const { owner, repo, commentId } = task
	await octokit.rest.reactions.createForIssueComment({
		owner,
		repo,
		comment_id: commentId,
		content: reaction,
	})
}

export const getReviewers = async function (octokit: Octokit, task: Task): Promise<string[]> {
	const { owner, repo, prNumber } = task
	const reviews = await octokit.paginate(octokit.rest.pulls.listReviews, {
		owner,
		repo,
		pull_number: prNumber,
		per_page: 100,
	})

	// Filter non collaborators and non approved reviews
	// Then map to usernames and remove invalid values
	const reviewers = reviews
		.filter(review => review.state === 'APPROVED')
		.filter(reviewer => reviewer.author_association !== 'NONE')
		.map(reviewer => reviewer?.user?.login)
		.filter(Boolean) as string[]
	
	// Remove duplicates
	return [...new Set(reviewers)]
}

export const requestReviewers = async function (octokit: Octokit, task: Task, prNumber: number, reviewers: string[]) {
	const { owner, repo } = task
	return octokit.rest.pulls.requestReviewers({
		owner,
		repo,
		pull_number: prNumber,
		reviewers
	})
}

export const createBackportPullRequest = async (octokit: Octokit, task: Task, head: string, conflicts = false) => {
	const { owner, repo, branch, prNumber, prTitle } = task

	return await octokit.rest.pulls.create({
		owner,
		repo,
		head,
		base: branch,
		body: `Backport of PR #${prNumber}`,
		title: `[${branch}] ${prTitle}`,
		draft: conflicts,
		maintainer_can_modify: true,
	})
}

export const getOpenPullRequestForBranch = async (octokit: Octokit, task: Task, head: string): Promise<{ number: number, html_url: string } | null> => {
	const { owner, repo } = task
	const { data } = await octokit.rest.pulls.list({
		owner,
		repo,
		head: `${owner}:${head}`,
		state: 'open',
	})
	return data[0] ?? null
}

export const updatePRBody = async (octokit: Octokit, task: Task, prNumber: number, body: string) => {
	const { owner, repo } = task
	return octokit.rest.pulls.update({
		owner,
		repo,
		pull_number: prNumber,
		body,
	})
}

export const getAvailableMilestones = async (octokit: Octokit, task: Task): Promise<Milestone[]> => {
	const { owner, repo } = task
	const data = await octokit.paginate(octokit.rest.issues.listMilestones, {
		owner,
		repo,
		state: 'open',
		per_page: 100,
	})

	return data as Milestone[]
}

export const getAvailableLabels = async (octokit: Octokit, task: Task): Promise<string[]> => {
	const { owner, repo } = task
	const labels = await octokit.paginate(octokit.rest.issues.listLabelsForRepo, {
		owner,
		repo,
		per_page: 100,
	})

	return labels.map(label => label.name)
}

export const getLabelsFromPR = async (octokit: Octokit, task: Task): Promise<string[]> => {
	const { owner, repo, prNumber } = task
	const labels = await octokit.paginate(octokit.rest.issues.listLabelsOnIssue, {
		owner,
		repo,
		issue_number: prNumber,
		per_page: 100,
	})

	return labels.map(label => label.name)
}

export const setPRLabels = async (octokit: Octokit, task: Task, prNumber: number, labels: string[]) => {
	const { owner, repo } = task
	return octokit.rest.issues.update({
		owner,
		repo,
		issue_number: prNumber,
		labels
	})
}

export const addPRLabel = async (octokit: Octokit, task: Task, prNumber: number, label: string) => {
	const { owner, repo } = task
	return octokit.rest.issues.addLabels({
		owner,
		repo,
		issue_number: prNumber,
		labels: [label]
	})
}

export const removePRLabel = async (octokit: Octokit, task: Task, prNumber: number, label: string) => {
	const { owner, repo } = task
	return octokit.rest.issues.removeLabel({
		owner,
		repo,
		issue_number: prNumber,
		name: label
	})
}

export const assignToPR = async (octokit: Octokit, task: Task, prNumber: number, assignees: string[]) => {
	const { owner, repo } = task
	return octokit.rest.issues.addAssignees({
		owner,
		repo,
		issue_number: prNumber,
		assignees
	})
}

export const setPRMilestone = async (octokit: Octokit, task: Task, prNumber: number, milestone: Milestone) => {
	const { owner, repo } = task
	return octokit.rest.issues.update({
		owner,
		repo,
		issue_number: prNumber,
		milestone: milestone.number
	})
}

export const getChangesFromPR = async (octokit: Octokit, task: Task, prNumber: number): Promise<PRChanges> => {
	const { owner, repo } = task

	const { data } = await octokit.rest.pulls.get({
		owner,
		repo,
		pull_number: prNumber,
	})

	return {
		additions: data.additions,
		deletions: data.deletions,
		changedFiles: data.changed_files,
	} as PRChanges
}

export const commentOnPR = async (octokit: Octokit, task: Task, body: string) => {
	const { owner, repo, prNumber } = task
	return octokit.rest.issues.createComment({
		owner,
		repo,
		issue_number: prNumber,
		body,
	})
}

export const getBackportRequestsFromPR = async (octokit: Octokit, task: Task): Promise<IssueComment[]> => {
	const { owner, repo, prNumber } = task
	const data = await octokit.paginate(octokit.rest.issues.listComments, {
		owner,
		repo,
		issue_number: prNumber,
		per_page: 100,
	})

	return data
		// Filter out invalid comments
		.filter(comment => comment?.body?.trim().startsWith(COMMAND_PREFIX))
		// Filter out forced requests
		.filter(comment => !comment?.body?.trim().startsWith(COMMAND_PREFIX + '!'))
		// Filter out comments from users not authorized to request backports.
		// Reactions are not looked at: anyone can add one to any comment.
		.filter(comment => isAllowedBackportAuthorAssociation(comment?.author_association)) as IssueComment[]
}
