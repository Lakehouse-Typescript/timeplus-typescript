import type { SelectUnion, Statement } from "./ast.ts";
import { alterRule } from "./alter.ts";
import { createRule } from "./create.ts";
import { explainRule } from "./explain.ts";
import { nameRule } from "./identifiers.ts";
import { insertRule } from "./insert.ts";
import { stringRule } from "./literals.ts";
import {
	checkRule,
	deleteRule,
	dropExternalTableRule,
	dropRule,
	externalDdlRule,
	killRule,
	optimizeRule,
	recoverRule,
	renameRule,
	transactionRule,
	unsubscribeRule,
	useRule,
	watchRule,
} from "./manage.ts";
import {
	alterNamedCollectionRule,
	createAlertRule,
	createDiskRule,
	createFormatSchemaRule,
	createFunctionRule,
	createNamedCollectionRule,
	createStoragePolicyRule,
	createTaskRule,
	dropAlertRule,
	dropDiskRule,
	dropFormatSchemaRule,
	dropFunctionRule,
	dropNamedCollectionRule,
	dropStoragePolicyRule,
	dropTaskRule,
} from "./objects.ts";
import { firstOf, keyword, namedKeyword, type Rule, rule } from "./parser.ts";
import { selectUnionRule } from "./select.ts";
import { setRule, settingsListRule } from "./settings.ts";
import {
	describeRule,
	showAccessRule,
	showAlertsRule,
	showCreateAlertRule,
	showCreateDiskRule,
	showCreateFormatSchemaRule,
	showCreateFunctionRule,
	showCreateTaskRule,
	showDisksRule,
	showFormatSchemasRule,
	showFunctionsRule,
	showPrivilegesRule,
	showProcesslistRule,
	showStoragePoliciesRule,
	showStreamsRule,
	showTasksRule,
	tablePropertiesRule,
} from "./show.ts";
import { backupRule, systemRule } from "./system.ts";

import { createQuotaRule, createRoleRule, createRowPolicyRule, createSettingsProfileRule, createUserRule } from "./access-entities.ts";
import {
	dropAccessEntityRule,
	grantRule,
	setRoleRule,
	showAccessEntitiesRule,
	showCreateAccessEntityRule,
	showGrantsRule,
} from "./access.ts";

/** All statements, in the order in which they are tried. The order shows in the messages of syntax errors. */

const SUBSCRIBE = keyword("SUBSCRIBE");
const TO = keyword("TO");

const subscribeRule: Rule<SelectUnion> = rule("SUBSCRIBE TO SELECT query, possibly with UNION", (parser) => {
	const query = parser.keyword(SUBSCRIBE) && parser.keyword(TO) ? selectUnionRule(parser) : undefined;
	return query && { ...query, executeMode: "subscribe" };
});

const INTO_OUTFILE = keyword("INTO OUTFILE");
const COMPRESSION = keyword("COMPRESSION");
const FORMAT = namedKeyword("FORMAT");
const SETTINGS = namedKeyword("SETTINGS");

type WithOutput = Extract<Statement, { output?: unknown }>;

const outputQuery = firstOf<WithOutput>(() => [
	explainRule,
	selectUnionRule,
	subscribeRule,
	unsubscribeRule,
	recoverRule,
	showCreateAccessEntityRule,
	showCreateFormatSchemaRule,
	showCreateAlertRule,
	showCreateFunctionRule,
	showCreateTaskRule,
	showCreateDiskRule,
	showFunctionsRule,
	showDisksRule,
	showStoragePoliciesRule,
	showStreamsRule,
	tablePropertiesRule,
	describeRule,
	showProcesslistRule,
	createRule,
	alterRule,
	renameRule,
	dropRule,
	dropExternalTableRule,
	checkRule,
	killRule,
	optimizeRule,
	watchRule,
	showFormatSchemasRule,
	showAlertsRule,
	showTasksRule,
	showAccessRule,
	showAccessEntitiesRule,
	showGrantsRule,
	showPrivilegesRule,
]);

const withOutputRule: Rule<Statement> = rule("Query with output", (parser) => {
	const query = outputQuery(parser);
	if (!query) return undefined;
	const output: NonNullable<WithOutput["output"]> = {};
	if (parser.keyword(INTO_OUTFILE, false)) {
		const outfile = stringRule(parser);
		if (outfile === undefined) return undefined;
		output.outfile = outfile;
		if (parser.keyword(COMPRESSION)) {
			const compression = stringRule(parser);
			if (compression === undefined) return undefined;
			output.compression = compression;
		}
	}
	for (let i = 0; i < 2; i++) {
		if (output.format === undefined && parser.keyword(FORMAT)) {
			const format = nameRule(parser);
			if (format === undefined) return undefined;
			output.format = format;
		} else if (!output.settings && parser.keyword(SETTINGS)) {
			const settings = settingsListRule(parser);
			if (!settings) return undefined;
			output.settings = settings.changes;
		} else break;
	}
	if (Object.keys(output).length > 0) query.output = output;
	return query;
});

const query = firstOf<Statement>(() => [
	withOutputRule,
	insertRule,
	useRule,
	setRoleRule,
	setRule,
	systemRule,
	createUserRule,
	createRoleRule,
	createQuotaRule,
	createRowPolicyRule,
	createSettingsProfileRule,
	createFunctionRule,
	createFormatSchemaRule,
	dropFormatSchemaRule,
	createDiskRule,
	dropDiskRule,
	createStoragePolicyRule,
	dropStoragePolicyRule,
	createAlertRule,
	dropAlertRule,
	createTaskRule,
	dropTaskRule,
	dropFunctionRule,
	createNamedCollectionRule,
	dropNamedCollectionRule,
	alterNamedCollectionRule,
	dropAccessEntityRule,
	grantRule,
	externalDdlRule,
	transactionRule,
	deleteRule,
	backupRule,
]);

export const queryRule: Rule<Statement> = rule("Query", (parser) => query(parser));
