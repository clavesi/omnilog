import { defineEnvVars } from "@sveltejs/kit/env";

const privateStatic = { static: true } as const;

export const variables = defineEnvVars({
	DATABASE_URL: privateStatic,
	BETTER_AUTH_SECRET: privateStatic,
	BETTER_AUTH_URL: privateStatic,
	GITHUB_CLIENT_ID: privateStatic,
	GITHUB_CLIENT_SECRET: privateStatic,
	GOOGLE_CLIENT_ID: privateStatic,
	GOOGLE_CLIENT_SECRET: privateStatic,
	TMDB_API_KEY: privateStatic,
	TWITCH_CLIENT_ID: privateStatic,
	TWITCH_CLIENT_SECRET: privateStatic,
	RESEND_API_KEY: privateStatic,
});
