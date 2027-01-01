import { Timeplus } from "timeplus-typescript";

const db = await Timeplus.open();
try {
	await db.exec("CREATE STREAM purchases (customer string, amount decimal(10, 2))");

	// Subscribe before the first insert so the loop sees both totals.
	const totals = await db.stream<{ customer: string; total: string }>(
		"SELECT customer, sum(amount) AS total FROM purchases GROUP BY customer EMIT ON UPDATE",
	);
	await db.insert("purchases", [{ customer: "Ada", amount: 12 }]);

	let updates = 0;
	for await (const { customer, total } of totals) {
		console.log(`${customer}: ${total}`);
		if (++updates === 2) break;
		await db.insert("purchases", [{ customer: "Ada", amount: "34.50" }]);
	}

	// table(…) reads the stored rows and finishes.
	const { rows } = await db.query("SELECT count() AS orders, max(amount) AS largest FROM table(purchases)");
	console.log(rows);
} finally {
	await db.close();
}
