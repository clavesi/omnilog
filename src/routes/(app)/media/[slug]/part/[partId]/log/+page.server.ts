import { fail, redirect } from "@sveltejs/kit";
import { requireUser } from "#lib/server/auth.ts";
import { getDefaultCommentPolicy } from "#lib/server/comments.ts";
import { db } from "#lib/server/db/index.ts";
import { logs } from "#lib/server/db/schema.ts";
import { parseLogFormData } from "#lib/server/log-form.ts";
import { requirePartForItem, requirePartForItemAction } from "#lib/server/log-routes.ts";
import { countUserLogsForPart } from "#lib/server/logs.ts";
import { recomputePartAggregate } from "#lib/server/media-aggregate.ts";
import { safeRelativePath } from "#lib/server/safe-path.ts";
import { getTagSuggestions, setLogTags } from "#lib/server/tags.ts";
import type { Actions, PageServerLoad } from "./$types";

export const load: PageServerLoad = async (event) => {
	const user = requireUser(event);
	const { params, url } = event;

	const { item, part } = await requirePartForItem(params.slug, params.partId);

	const priorCount = await countUserLogsForPart(user.id, part.id);

	// returnTo lets the user land back on the episode page after saving (from ?returnTo= on the URL).
	const returnTo = safeRelativePath(url.searchParams.get("returnTo"), `/media/${params.slug}/part/${params.partId}`);

	return {
		defaultCommentPolicy: await getDefaultCommentPolicy(user.id),
		tagSuggestions: await getTagSuggestions(user.id),
		item,
		part,
		hasPriorLog: priorCount > 0,
		today: new Date().toISOString().slice(0, 10),
		returnTo,
	};
};

export const actions: Actions = {
	default: async (event) => {
		const user = requireUser(event);
		const { request, params } = event;

		const resolved = await requirePartForItemAction(params.slug, params.partId);
		if ("status" in resolved) return resolved;
		const { part } = resolved;

		const form = await request.formData();
		const returnTo = safeRelativePath(
			form.get("returnTo") as string | null,
			`/media/${params.slug}/part/${params.partId}`,
		);

		const parsed = parseLogFormData(form);
		if (!parsed.ok) return fail(400, { error: parsed.error });

		const { rating, loggedAt, reviewBody, reviewTitle, containsSpoilers, isPublic, isRewatch, commentPolicy, tags } =
			parsed.fields;

		const [created] = await db
			.insert(logs)
			.values({
				userId: user.id,
				commentPolicy: commentPolicy ?? (await getDefaultCommentPolicy(user.id)),
				mediaItemId: null,
				mediaPartId: part.id,
				loggedAt,
				rating,
				reviewTitle,
				reviewBody,
				containsSpoilers: containsSpoilers && reviewBody !== null,
				isRewatch,
				isPublic,
			})
			.returning({ id: logs.id });

		await setLogTags(created.id, tags);

		await recomputePartAggregate(part.id);

		redirect(303, returnTo);
	},
};
