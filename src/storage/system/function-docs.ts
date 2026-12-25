/** What `system.functions` says about a function. */
export interface FunctionDocs {
	readonly description: string;
	readonly syntax?: string;
	readonly args?: string;
	readonly returned?: string;
	readonly examples?: string;
	readonly categories?: string;
}

/** Descriptions of functions by name. Made by scripts/generate-system-lists.ts. */
export const functionDocs: Readonly<Record<string, FunctionDocs>> = {
	add_interval: {
		description:
			"\nAdds an interval to another interval or tuple of intervals. The returned value is tuple of intervals.\n[example:tuple]\n[example:interval1]\n\nIf the types of the first interval (or the interval in the tuple) and the second interval are the same they will be merged into one interval.\n[example:interval2]\n",
		examples:
			"tuple:\n\n``` sql\nSELECT add_interval((INTERVAL 1 DAY, INTERVAL 1 YEAR), INTERVAL 1 MONTH)\n```\n\n``` text\n\n```\ninterval1:\n\n``` sql\nSELECT add_interval(INTERVAL 1 DAY, INTERVAL 1 MONTH)\n```\n\n``` text\n\n```\ninterval2:\n\n``` sql\nSELECT add_interval(INTERVAL 1 DAY, INTERVAL 1 DAY)\n```\n\n``` text\n\n```\n",
		categories: "Dates and Times",
	},
	add_tuple_of_intervals: {
		description: "\nConsecutively adds a tuple of intervals to a date or a datetime.\n[example:tuple]\n",
		examples:
			"tuple:\n\n``` sql\nWITH to_date('2018-01-01') AS date SELECT add_tuple_of_intervals(date, (INTERVAL 1 DAY, INTERVAL 1 YEAR))\n```\n\n``` text\n\n```\n",
		categories: "Dates and Times",
	},
	ascii: {
		description:
			"\nReturns the ASCII code point of the first character of str.  The result type is Int32.\n\nIf s is empty, the result is 0. If the first character is not an ASCII character or not part of the Latin-1 Supplement range of UTF-16, the result is undefined)\n        ",
		examples: "ascii:\n\n``` sql\nSELECT ascii('234')\n```\n\n``` text\n\n```\n",
		categories: "String",
	},
	asin: {
		description:
			"\nCalculates the arcsine of the argument.\n\nTakes arbitrary numeric type, which includes floating point and integer numbers, as well as big integers and decimals and returns Float64.\n\nFor arguments in range [-1, 1] it returns the value in range of [-pi() / 2, pi() / 2].\n\nIt represents an inverse function to function 'sin' on this range:\n[example:inverse]\n\nIt always returns float64, even if the argument has float32 type:\n[example:float32]\n\nFor arguments outside of this range, it returns nan:\n[example:nan]\n\nEvery self-respectful data scientist knows how to apply arcsine to improve ads click-through rate with ClickHouse.\nFor more details, see [https://en.wikipedia.org/wiki/Inverse_trigonometric_functions].\n",
		examples:
			"inverse:\n\n``` sql\nSELECT asin(1.0) = pi() / 2, sin(asin(1)), asin(sin(1))\n```\n\n``` text\n\n```\nfloat32:\n\n``` sql\nSELECT to_type_name(asin(1.0::float32))\n```\n\n``` text\n\n```\nnan:\n\n``` sql\nSELECT asin(1.1), asin(-2), asin(inf), asin(nan)\n```\n\n``` text\n\n```\n",
		categories: "Mathematical",
	},
	blake3: {
		description:
			"\nCalculates BLAKE3 hash string and returns the resulting set of bytes as fixed_string.\nThis cryptographic hash-function is integrated into proton with BLAKE3 Rust library.\nThe function is rather fast and shows approximately two times faster performance compared to SHA-2, while generating hashes of the same length as SHA-256.\nIt returns a blake3 hash as a byte array with type fixed_string(32).\n",
		examples: "hash:\n\n``` sql\nSELECT hex(blake3('ABC'))\n```\n\n``` text\n\n```\n",
		categories: "Hash",
	},
	cut_to_first_significant_subdomain: {
		description:
			'Returns the part of the domain that includes top-level subdomains up to the "first significant subdomain" (see documentation of the `firstSignificantSubdomain`).',
		examples:
			"cutToFirstSignificantSubdomain1:\n\n``` sql\nSELECT cut_to_first_significant_subdomain('https://news.clickhouse.com.tr/')\n```\n\n``` text\n\n```\ncutToFirstSignificantSubdomain2:\n\n``` sql\nSELECT cut_to_first_significant_subdomain('www.tr')\n```\n\n``` text\n\n```\ncutToFirstSignificantSubdomain3:\n\n``` sql\nSELECT cut_to_first_significant_subdomain('tr')\n```\n\n``` text\n\n```\n",
		categories: "URL",
	},
	cut_to_first_significant_subdomain_custom: {
		description:
			"\nReturns the part of the domain that includes top-level subdomains up to the first significant subdomain. Accepts custom TLD list name.\n\nCan be useful if you need fresh TLD list or you have custom.\n        ",
		examples:
			"cutToFirstSignificantSubdomainCustom:\n\n``` sql\nSELECT cut_to_first_significant_subdomain_custom('bar.foo.there-is-no-such-domain', 'public_suffix_list');\n```\n\n``` text\n\n```\n",
		categories: "URL",
	},
	cut_to_first_significant_subdomain_custom_rfc: {
		description: "Similar to `cut_to_first_significant_subdomain_custom` but follows stricter rules according to RFC 3986.",
		categories: "URL",
	},
	cut_to_first_significant_subdomain_custom_with_www: {
		description:
			"\nReturns the part of the domain that includes top-level subdomains up to the first significant subdomain without stripping `www`.\nAccepts custom TLD list name from config.\n\nCan be useful if you need fresh TLD list or you have custom.\n        ",
		examples:
			"cutToFirstSignificantSubdomainCustomWithWWW:\n\n``` sql\nSELECT cut_to_first_significant_subdomain_custom_with_www('www.foo', 'public_suffix_list')\n```\n\n``` text\n\n```\n",
		categories: "URL",
	},
	cut_to_first_significant_subdomain_custom_with_www_rfc: {
		description: "Similar to `cut_to_first_significant_subdomain_custom_with_www` but follows stricter rules according to RFC 3986.",
		categories: "URL",
	},
	cut_to_first_significant_subdomain_rfc: {
		description:
			"Similar to `cut_to_first_significant_subdomain` but follows stricter rules to be compatible with RFC 3986 and less performant.",
		categories: "URL",
	},
	cut_to_first_significant_subdomain_with_www: {
		description:
			'Returns the part of the domain that includes top-level subdomains up to the "first significant subdomain", without stripping "www".',
		categories: "URL",
	},
	cut_to_first_significant_subdomain_with_www_rfc: {
		description:
			"Similar to `cut_to_first_significant_subdomain_with_www` but follows stricter rules to be compatible with RFC 3986 and less performant.",
		categories: "URL",
	},
	dict_get: {
		description:
			"\nRetrieves values from a dictionary.\n\nAccepts 3 parameters:\n-- name of the dictionary;\n-- name of the column of the dictionary or tuple of column names;\n-- key value - expression returning dictionary key-type value or tuple-type value - depending on the dictionary configuration;\n\nReturned value: value of the dictionary attribute parsed in the attribute’s data type if key is found, otherwise <null_value> element specified in the dictionary configuration.\n\nThrows an exception if cannot parse the value of the attribute or the value does not match the attribute data type.\n",
	},
	dict_get_all: {
		description:
			"\nRetrieves all values from a dictionary corresponding to the given key values.\n\nAccepts 3 or 4 parameters:\n-- name of the dictionary;\n-- name of the column of the dictionary or tuple of column names;\n-- key value - expression returning dictionary key-type value or tuple-type value - depending on the dictionary configuration;\n-- [optional] maximum number of values to return for each attribute;\n\nReturned value: array of dictionary attribute values parsed in the attribute's data type if key is found, otherwise empty array.\n\nThrows an exception if cannot parse the value of the attribute, the value does not match the attribute data type, or the dictionary doesn't support this function.\n",
	},
	dict_get_children: {
		description:
			"\nReturns first-level children as an array of indexes. It is the inverse transformation for dictGetHierarchy.\nAccepts 2 parameters: name of the dictionary, key value - expression returning a uint64-type value.\nReturned value: first-level descendants for the key, type of array(uint64)\n",
	},
	dict_get_date: {
		description:
			"\nRetrieves values from a dictionary.\n\nAccepts 3 parameters:\n-- name of the dictionary;\n-- name of the column of the dictionary or tuple of column names;\n-- key value - expression returning dictionary key-type value or tuple-type value - depending on the dictionary configuration;\n\nReturned value: value of the dictionary attribute parsed in the date if key is found, otherwise <null_value> element specified in the dictionary configuration.\n\nThrows an exception if cannot parse the value of the attribute or the value does not match the attribute data type.\n",
	},
	dict_get_date_or_default: {
		description:
			"\nRetrieves values from a dictionary.\n\nAccepts 4 parameters:\n-- name of the dictionary;\n-- name of the column of the dictionary or tuple of column names;\n-- key value - expression returning dictionary key-type value or tuple-type value - depending on the dictionary configuration;\n-- default values returned if the dictionary does not contain a row with the key value;\n\nReturned value: value of the dictionary attribute parsed in the date if key is found, otherwise default value.\n\nThrows an exception if cannot parse the value of the attribute or the value does not match the attribute data type.\n",
	},
	dict_get_datetime: {
		description:
			"\nRetrieves values from a dictionary.\n\nAccepts 3 parameters:\n-- name of the dictionary;\n-- name of the column of the dictionary or tuple of column names;\n-- key value - expression returning dictionary key-type value or tuple-type value - depending on the dictionary configuration;\n\nReturned value: value of the dictionary attribute parsed in the datetime if key is found, otherwise <null_value> element specified in the dictionary configuration.\n\nThrows an exception if cannot parse the value of the attribute or the value does not match the attribute data type.\n",
	},
	dict_get_datetime_or_default: {
		description:
			"\nRetrieves values from a dictionary.\n\nAccepts 4 parameters:\n-- name of the dictionary;\n-- name of the column of the dictionary or tuple of column names;\n-- key value - expression returning dictionary key-type value or tuple-type value - depending on the dictionary configuration;\n-- default values returned if the dictionary does not contain a row with the key value;\n\nReturned value: value of the dictionary attribute parsed in the datetime if key is found, otherwise default value.\n\nThrows an exception if cannot parse the value of the attribute or the value does not match the attribute data type.\n",
	},
	dict_get_descendants: {
		description:
			"\nReturns all descendants as if dictGetChildren function was applied level times recursively.\nAccepts 3 parameters: name of the dictionary, key value - expression returning a uint64-type value, level — hierarchy level - If level = 0 returns all descendants to the end - uint8\nReturned value: descendants for the key, type of array(uint64)\n",
	},
	dict_get_float32: {
		description:
			"\nRetrieves values from a dictionary.\n\nAccepts 3 parameters:\n-- name of the dictionary;\n-- name of the column of the dictionary or tuple of column names;\n-- key value - expression returning dictionary key-type value or tuple-type value - depending on the dictionary configuration;\n\nReturned value: value of the dictionary attribute parsed in the float32 if key is found, otherwise <null_value> element specified in the dictionary configuration.\n\nThrows an exception if cannot parse the value of the attribute or the value does not match the attribute data type.\n",
	},
	dict_get_float32_or_default: {
		description:
			"\nRetrieves values from a dictionary.\n\nAccepts 4 parameters:\n-- name of the dictionary;\n-- name of the column of the dictionary or tuple of column names;\n-- key value - expression returning dictionary key-type value or tuple-type value - depending on the dictionary configuration;\n-- default values returned if the dictionary does not contain a row with the key value;\n\nReturned value: value of the dictionary attribute parsed in the float32 if key is found, otherwise default value.\n\nThrows an exception if cannot parse the value of the attribute or the value does not match the attribute data type.\n",
	},
	dict_get_float64: {
		description:
			"\nRetrieves values from a dictionary.\n\nAccepts 3 parameters:\n-- name of the dictionary;\n-- name of the column of the dictionary or tuple of column names;\n-- key value - expression returning dictionary key-type value or tuple-type value - depending on the dictionary configuration;\n\nReturned value: value of the dictionary attribute parsed in the float64 if key is found, otherwise <null_value> element specified in the dictionary configuration.\n\nThrows an exception if cannot parse the value of the attribute or the value does not match the attribute data type.\n",
	},
	dict_get_float64_or_default: {
		description:
			"\nRetrieves values from a dictionary.\n\nAccepts 4 parameters:\n-- name of the dictionary;\n-- name of the column of the dictionary or tuple of column names;\n-- key value - expression returning dictionary key-type value or tuple-type value - depending on the dictionary configuration;\n-- default values returned if the dictionary does not contain a row with the key value;\n\nReturned value: value of the dictionary attribute parsed in the float64 if key is found, otherwise default value.\n\nThrows an exception if cannot parse the value of the attribute or the value does not match the attribute data type.\n",
	},
	dict_get_hierarchy: {
		description:
			"\nCreates an array, containing all the parents of a key in the hierarchical dictionary.\nAccepts 2 parameters: name of the dictionary, key value - expression returning a uint64-type value.\nReturned value: parents for the key, type of array(uint64)\n",
	},
	dict_get_int16: {
		description:
			"\nRetrieves values from a dictionary.\n\nAccepts 3 parameters:\n-- name of the dictionary;\n-- name of the column of the dictionary or tuple of column names;\n-- key value - expression returning dictionary key-type value or tuple-type value - depending on the dictionary configuration;\n\nReturned value: value of the dictionary attribute parsed in the int16 if key is found, otherwise <null_value> element specified in the dictionary configuration.\n\nThrows an exception if cannot parse the value of the attribute or the value does not match the attribute data type.\n",
	},
	dict_get_int16_or_default: {
		description:
			"\nRetrieves values from a dictionary.\n\nAccepts 4 parameters:\n-- name of the dictionary;\n-- name of the column of the dictionary or tuple of column names;\n-- key value - expression returning dictionary key-type value or tuple-type value - depending on the dictionary configuration;\n-- default values returned if the dictionary does not contain a row with the key value;\n\nReturned value: value of the dictionary attribute parsed in the int16 if key is found, otherwise default value.\n\nThrows an exception if cannot parse the value of the attribute or the value does not match the attribute data type.\n",
	},
	dict_get_int32: {
		description:
			"\nRetrieves values from a dictionary.\n\nAccepts 3 parameters:\n-- name of the dictionary;\n-- name of the column of the dictionary or tuple of column names;\n-- key value - expression returning dictionary key-type value or tuple-type value - depending on the dictionary configuration;\n\nReturned value: value of the dictionary attribute parsed in the int32 if key is found, otherwise <null_value> element specified in the dictionary configuration.\n\nThrows an exception if cannot parse the value of the attribute or the value does not match the attribute data type.\n",
	},
	dict_get_int32_or_default: {
		description:
			"\nRetrieves values from a dictionary.\n\nAccepts 4 parameters:\n-- name of the dictionary;\n-- name of the column of the dictionary or tuple of column names;\n-- key value - expression returning dictionary key-type value or tuple-type value - depending on the dictionary configuration;\n-- default values returned if the dictionary does not contain a row with the key value;\n\nReturned value: value of the dictionary attribute parsed in the int32 if key is found, otherwise default value.\n\nThrows an exception if cannot parse the value of the attribute or the value does not match the attribute data type.\n",
	},
	dict_get_int64: {
		description:
			"\nRetrieves values from a dictionary.\n\nAccepts 3 parameters:\n-- name of the dictionary;\n-- name of the column of the dictionary or tuple of column names;\n-- key value - expression returning dictionary key-type value or tuple-type value - depending on the dictionary configuration;\n\nReturned value: value of the dictionary attribute parsed in the int64 if key is found, otherwise <null_value> element specified in the dictionary configuration.\n\nThrows an exception if cannot parse the value of the attribute or the value does not match the attribute data type.\n",
	},
	dict_get_int64_or_default: {
		description:
			"\nRetrieves values from a dictionary.\n\nAccepts 4 parameters:\n-- name of the dictionary;\n-- name of the column of the dictionary or tuple of column names;\n-- key value - expression returning dictionary key-type value or tuple-type value - depending on the dictionary configuration;\n-- default values returned if the dictionary does not contain a row with the key value;\n\nReturned value: value of the dictionary attribute parsed in the int64 if key is found, otherwise default value.\n\nThrows an exception if cannot parse the value of the attribute or the value does not match the attribute data type.\n",
	},
	dict_get_int8: {
		description:
			"\nRetrieves values from a dictionary.\n\nAccepts 3 parameters:\n-- name of the dictionary;\n-- name of the column of the dictionary or tuple of column names;\n-- key value - expression returning dictionary key-type value or tuple-type value - depending on the dictionary configuration;\n\nReturned value: value of the dictionary attribute parsed in the int8 if key is found, otherwise <null_value> element specified in the dictionary configuration.\n\nThrows an exception if cannot parse the value of the attribute or the value does not match the attribute data type.\n",
	},
	dict_get_int8_or_default: {
		description:
			"\nRetrieves values from a dictionary.\n\nAccepts 4 parameters:\n-- name of the dictionary;\n-- name of the column of the dictionary or tuple of column names;\n-- key value - expression returning dictionary key-type value or tuple-type value - depending on the dictionary configuration;\n-- default values returned if the dictionary does not contain a row with the key value;\n\nReturned value: value of the dictionary attribute parsed in the int8 if key is found, otherwise default value.\n\nThrows an exception if cannot parse the value of the attribute or the value does not match the attribute data type.\n",
	},
	dict_get_ipv4: {
		description:
			"\nRetrieves values from a dictionary.\n\nAccepts 3 parameters:\n-- name of the dictionary;\n-- name of the column of the dictionary or tuple of column names;\n-- key value - expression returning dictionary key-type value or tuple-type value - depending on the dictionary configuration;\n\nReturned value: value of the dictionary attribute parsed in the ipv4 if key is found, otherwise <null_value> element specified in the dictionary configuration.\n\nThrows an exception if cannot parse the value of the attribute or the value does not match the attribute data type.\n",
	},
	dict_get_ipv4_or_default: {
		description:
			"\nRetrieves values from a dictionary.\n\nAccepts 4 parameters:\n-- name of the dictionary;\n-- name of the column of the dictionary or tuple of column names;\n-- key value - expression returning dictionary key-type value or tuple-type value - depending on the dictionary configuration;\n-- default values returned if the dictionary does not contain a row with the key value;\n\nReturned value: value of the dictionary attribute parsed in the ipv4 if key is found, otherwise default value.\n\nThrows an exception if cannot parse the value of the attribute or the value does not match the attribute data type.\n",
	},
	dict_get_ipv6: {
		description:
			"\nRetrieves values from a dictionary.\n\nAccepts 3 parameters:\n-- name of the dictionary;\n-- name of the column of the dictionary or tuple of column names;\n-- key value - expression returning dictionary key-type value or tuple-type value - depending on the dictionary configuration;\n\nReturned value: value of the dictionary attribute parsed in the ipv6 if key is found, otherwise <null_value> element specified in the dictionary configuration.\n\nThrows an exception if cannot parse the value of the attribute or the value does not match the attribute data type.\n",
	},
	dict_get_ipv6_or_default: {
		description:
			"\nRetrieves values from a dictionary.\n\nAccepts 4 parameters:\n-- name of the dictionary;\n-- name of the column of the dictionary or tuple of column names;\n-- key value - expression returning dictionary key-type value or tuple-type value - depending on the dictionary configuration;\n-- default values returned if the dictionary does not contain a row with the key value;\n\nReturned value: value of the dictionary attribute parsed in the ipv6 if key is found, otherwise default value.\n\nThrows an exception if cannot parse the value of the attribute or the value does not match the attribute data type.\n",
	},
	dict_get_or_default: {
		description:
			"\nRetrieves values from a dictionary.\n\nAccepts 4 parameters:\n-- name of the dictionary;\n-- name of the column of the dictionary or tuple of column names;\n-- key value - expression returning dictionary key-type value or tuple-type value - depending on the dictionary configuration;\n-- default values returned if the dictionary does not contain a row with the key value;\n\nReturned value: value of the dictionary attribute parsed in the attribute’s data type if key is found, otherwise default value.\n\nThrows an exception if cannot parse the value of the attribute or the value does not match the attribute data type.\n",
	},
	dict_get_or_null: {
		description:
			"\nRetrieves values from a dictionary.\n\nAccepts 3 parameters:\n-- name of the dictionary;\n-- name of the column of the dictionary or tuple of column names;\n-- key value - expression returning dictionary key-type value or tuple-type value - depending on the dictionary configuration;\n\nReturned value: value of the dictionary attribute parsed in the attribute’s data type if key is found, otherwise null.\n\nThrows an exception if cannot parse the value of the attribute or the value does not match the attribute data type.\n",
	},
	dict_get_string: {
		description:
			"\nRetrieves values from a dictionary.\n\nAccepts 3 parameters:\n-- name of the dictionary;\n-- name of the column of the dictionary or tuple of column names;\n-- key value - expression returning dictionary key-type value or tuple-type value - depending on the dictionary configuration;\n\nReturned value: value of the dictionary attribute parsed in the string if key is found, otherwise <null_value> element specified in the dictionary configuration.\n\nThrows an exception if cannot parse the value of the attribute or the value does not match the attribute data type.\n",
	},
	dict_get_string_or_default: {
		description:
			"\nRetrieves values from a dictionary.\n\nAccepts 4 parameters:\n-- name of the dictionary;\n-- name of the column of the dictionary or tuple of column names;\n-- key value - expression returning dictionary key-type value or tuple-type value - depending on the dictionary configuration;\n-- default values returned if the dictionary does not contain a row with the key value;\n\nReturned value: value of the dictionary attribute parsed in the string if key is found, otherwise default value.\n\nThrows an exception if cannot parse the value of the attribute or the value does not match the attribute data type.\n",
	},
	dict_get_uint16: {
		description:
			"\nRetrieves values from a dictionary.\n\nAccepts 3 parameters:\n-- name of the dictionary;\n-- name of the column of the dictionary or tuple of column names;\n-- key value - expression returning dictionary key-type value or tuple-type value - depending on the dictionary configuration;\n\nReturned value: value of the dictionary attribute parsed in the uint16 if key is found, otherwise <null_value> element specified in the dictionary configuration.\n\nThrows an exception if cannot parse the value of the attribute or the value does not match the attribute data type.\n",
	},
	dict_get_uint16_or_default: {
		description:
			"\nRetrieves values from a dictionary.\n\nAccepts 4 parameters:\n-- name of the dictionary;\n-- name of the column of the dictionary or tuple of column names;\n-- key value - expression returning dictionary key-type value or tuple-type value - depending on the dictionary configuration;\n-- default values returned if the dictionary does not contain a row with the key value;\n\nReturned value: value of the dictionary attribute parsed in the uint16 if key is found, otherwise default value.\n\nThrows an exception if cannot parse the value of the attribute or the value does not match the attribute data type.\n",
	},
	dict_get_uint32: {
		description:
			"\nRetrieves values from a dictionary.\n\nAccepts 3 parameters:\n-- name of the dictionary;\n-- name of the column of the dictionary or tuple of column names;\n-- key value - expression returning dictionary key-type value or tuple-type value - depending on the dictionary configuration;\n\nReturned value: value of the dictionary attribute parsed in the uint32 if key is found, otherwise <null_value> element specified in the dictionary configuration.\n\nThrows an exception if cannot parse the value of the attribute or the value does not match the attribute data type.\n",
	},
	dict_get_uint32_or_default: {
		description:
			"\nRetrieves values from a dictionary.\n\nAccepts 4 parameters:\n-- name of the dictionary;\n-- name of the column of the dictionary or tuple of column names;\n-- key value - expression returning dictionary key-type value or tuple-type value - depending on the dictionary configuration;\n-- default values returned if the dictionary does not contain a row with the key value;\n\nReturned value: value of the dictionary attribute parsed in the uint32 if key is found, otherwise default value.\n\nThrows an exception if cannot parse the value of the attribute or the value does not match the attribute data type.\n",
	},
	dict_get_uint64: {
		description:
			"\nRetrieves values from a dictionary.\n\nAccepts 3 parameters:\n-- name of the dictionary;\n-- name of the column of the dictionary or tuple of column names;\n-- key value - expression returning dictionary key-type value or tuple-type value - depending on the dictionary configuration;\n\nReturned value: value of the dictionary attribute parsed in the uint64 if key is found, otherwise <null_value> element specified in the dictionary configuration.\n\nThrows an exception if cannot parse the value of the attribute or the value does not match the attribute data type.\n",
	},
	dict_get_uint64_or_default: {
		description:
			"\nRetrieves values from a dictionary.\n\nAccepts 4 parameters:\n-- name of the dictionary;\n-- name of the column of the dictionary or tuple of column names;\n-- key value - expression returning dictionary key-type value or tuple-type value - depending on the dictionary configuration;\n-- default values returned if the dictionary does not contain a row with the key value;\n\nReturned value: value of the dictionary attribute parsed in the uint64 if key is found, otherwise default value.\n\nThrows an exception if cannot parse the value of the attribute or the value does not match the attribute data type.\n",
	},
	dict_get_uint8: {
		description:
			"\nRetrieves values from a dictionary.\n\nAccepts 3 parameters:\n-- name of the dictionary;\n-- name of the column of the dictionary or tuple of column names;\n-- key value - expression returning dictionary key-type value or tuple-type value - depending on the dictionary configuration;\n\nReturned value: value of the dictionary attribute parsed in the uint8 if key is found, otherwise <null_value> element specified in the dictionary configuration.\n\nThrows an exception if cannot parse the value of the attribute or the value does not match the attribute data type.\n",
	},
	dict_get_uint8_or_default: {
		description:
			"\nRetrieves values from a dictionary.\n\nAccepts 4 parameters:\n-- name of the dictionary;\n-- name of the column of the dictionary or tuple of column names;\n-- key value - expression returning dictionary key-type value or tuple-type value - depending on the dictionary configuration;\n-- default values returned if the dictionary does not contain a row with the key value;\n\nReturned value: value of the dictionary attribute parsed in the uint8 if key is found, otherwise default value.\n\nThrows an exception if cannot parse the value of the attribute or the value does not match the attribute data type.\n",
	},
	dict_get_uuid: {
		description:
			"\nRetrieves values from a dictionary.\n\nAccepts 3 parameters:\n-- name of the dictionary;\n-- name of the column of the dictionary or tuple of column names;\n-- key value - expression returning dictionary key-type value or tuple-type value - depending on the dictionary configuration;\n\nReturned value: value of the dictionary attribute parsed in the uuid if key is found, otherwise <null_value> element specified in the dictionary configuration.\n\nThrows an exception if cannot parse the value of the attribute or the value does not match the attribute data type.\n",
	},
	dict_get_uuid_or_default: {
		description:
			"\nRetrieves values from a dictionary.\n\nAccepts 4 parameters:\n-- name of the dictionary;\n-- name of the column of the dictionary or tuple of column names;\n-- key value - expression returning dictionary key-type value or tuple-type value - depending on the dictionary configuration;\n-- default values returned if the dictionary does not contain a row with the key value;\n\nReturned value: value of the dictionary attribute parsed in the uuid if key is found, otherwise default value.\n\nThrows an exception if cannot parse the value of the attribute or the value does not match the attribute data type.\n",
	},
	dict_has: {
		description:
			"\nChecks whether a key is present in a dictionary.\nAccepts 2 parameters: name of the dictionary, key value - expression returning dictionary key-type value or tuple-type value - depending on the dictionary configuration.\nReturned value: 0 if there is no key, 1 if there is a key, type of uint8\n",
	},
	dict_is_in: {
		description:
			"\nChecks the ancestor of a key through the whole hierarchical chain in the dictionary.\nAccepts 3 parameters: name of the dictionary, key to be checked - expression returning a UInt64-type value, alleged ancestor of the key - expression returning a uint64-type.\nReturned value: 0 if key is not a child of the ancestor, 1 if key is a child of the ancestor or if key is the ancestor, type of uint8\n",
	},
	display_name: {
		description: "\nReturns the value of `display_name` from config or server FQDN if not set.\n\n[example:displayName]\n",
		examples: "displayName:\n\n``` sql\nSELECT display_name();\n```\n\n``` text\n\n```\n",
		categories: "Other",
	},
	divide_decimal: {
		description: "Decimal division with given precision. Slower than simple `divide`, but has controlled precision and no sound overflows",
	},
	domain: {
		description:
			"\nExtracts the hostname from a URL.\n\nThe URL can be specified with or without a scheme.\nIf the argument can't be parsed as URL, the function returns an empty string.\n        ",
		examples: "domain:\n\n``` sql\nSELECT domain('svn+ssh://some.svn-hosting.com:80/repo/trunk')\n```\n\n``` text\n\n```\n",
		categories: "URL",
	},
	domain_rfc: {
		description: "Similar to `domain` but follows stricter rules to be compatible with RFC 3986 and less performant.",
		categories: "URL",
	},
	domain_without_www: {
		description:
			'\nExtracts the hostname from a URL, removing the leading "www." if present.\n\nThe URL can be specified with or without a scheme.\nIf the argument can\'t be parsed as URL, the function returns an empty string.\n        ',
		examples: "domainWithoutWWW:\n\n``` sql\nSELECT domain_without_www('https://www.clickhouse.com')\n```\n\n``` text\n\n```\n",
		categories: "URL",
	},
	domain_without_www_rfc: {
		description: "Similar to `domain_without_www` but follows stricter rules to be compatible with RFC 3986 and less performant.",
		categories: "URL",
	},
	dynamicElement: {
		description: "\nExtracts a column with specified type from a `Dynamic` column.\n",
		syntax: "dynamicElement(dynamic, type_name)",
		args: "- dynamic:Dynamic column\n- type_name:The name of the variant type to extract\n",
		examples:
			"Example:\n\n``` sql\n\nCREATE TABLE test (d Dynamic) ENGINE = Memory;\nINSERT INTO test VALUES (NULL), (42), ('Hello, World!'), ([1, 2, 3]);\nSELECT d, dynamicType(d), dynamicElement(d, 'String'), dynamicElement(d, 'Int64'), dynamicElement(d, 'Array(Int64)'), dynamicElement(d, 'Date'), dynamicElement(d, 'Array(String)') FROM test;\n```\n\n``` text\n\n┌─d─────────────┬─dynamicType(d)─┬─dynamicElement(d, 'String')─┬─dynamicElement(d, 'Int64')─┬─dynamicElement(d, 'Array(Int64)')─┬─dynamicElement(d, 'Date')─┬─dynamicElement(d, 'Array(String)')─┐\n│ ᴺᵁᴸᴸ          │ None           │ ᴺᵁᴸᴸ                        │                       ᴺᵁᴸᴸ │ []                                │                      ᴺᵁᴸᴸ │ []                                 │\n│ 42            │ Int64          │ ᴺᵁᴸᴸ                        │                         42 │ []                                │                      ᴺᵁᴸᴸ │ []                                 │\n│ Hello, World! │ String         │ Hello, World!               │                       ᴺᵁᴸᴸ │ []                                │                      ᴺᵁᴸᴸ │ []                                 │\n│ [1,2,3]       │ Array(Int64)   │ ᴺᵁᴸᴸ                        │                       ᴺᵁᴸᴸ │ [1,2,3]                           │                      ᴺᵁᴸᴸ │ []                                 │\n└───────────────┴────────────────┴─────────────────────────────┴────────────────────────────┴───────────────────────────────────┴───────────────────────────┴────────────────────────────────────┘\n\n```\n",
		categories: "Dynamic",
	},
	dynamic_type: {
		description: "\nReturns the variant type name for each row of `dynamic` column. If row contains NULL, it returns 'none' for it.\n",
		syntax: "dynamic_type(dynamic)",
		args: "- dynamic:dynamic column\n",
		examples:
			"Example:\n\n``` sql\n\nCREATE TABLE test (d Dynamic) ENGINE = Memory;\nINSERT INTO test VALUES (NULL), (42), ('Hello, World!'), ([1, 2, 3]);\nSELECT d, dynamicType(d) FROM test;\n\n```\n\n``` text\n\n┌─d─────────────┬─dynamic_type(d)─┐\n│ ᴺᵁᴸᴸ          │ none            │\n│ 42            │ int64           │\n│ Hello, World! │ string          │\n│ [1,2,3]       │ array(int64)    │\n└───────────────┴─────────────────┘\n\n```\n",
		categories: "Variant",
	},
	extract_key_value_pairs: {
		description:
			"Extracts key-value pairs from any string. The string does not need to be 100% structured in a key value pair format;\n\n            It can contain noise (e.g. log files). The key-value pair format to be interpreted should be specified via function arguments.\n\n            A key-value pair consists of a key followed by a `key_value_delimiter` and a value. Quoted keys and values are also supported. Key value pairs must be separated by pair delimiters.\n\n            **Syntax**\n            ``` sql\n            extract_key_value_pairs(data, [key_value_delimiter], [pair_delimiter], [quoting_character])\n            ```\n\n            **Arguments**\n            - `data` - String to extract key-value pairs from. [String](../../sql-reference/data-types/string.md) or [FixedString](../../sql-reference/data-types/fixedstring.md).\n            - `key_value_delimiter` - Character to be used as delimiter between the key and the value. Defaults to `:`. [String](../../sql-reference/data-types/string.md) or [FixedString](../../sql-reference/data-types/fixedstring.md).\n            - `pair_delimiters` - Set of character to be used as delimiters between pairs. Defaults to `\\space`, `,` and `;`. [String](../../sql-reference/data-types/string.md) or [FixedString](../../sql-reference/data-types/fixedstring.md).\n            - `quoting_character` - Character to be used as quoting character. Defaults to `\"`. [String](../../sql-reference/data-types/string.md) or [FixedString](../../sql-reference/data-types/fixedstring.md).\n\n            **Returned values**\n            - The extracted key-value pairs in a Map(String, String).\n\n            **Examples**\n\n            Query:\n\n            **Simple case**\n            ``` sql\n            arthur :) select extract_key_value_pairs('name:neymar, age:31 team:psg,nationality:brazil') as kv\n\n            SELECT extract_key_value_pairs('name:neymar, age:31 team:psg,nationality:brazil') as kv\n\n            Query id: f9e0ca6f-3178-4ee2-aa2c-a5517abb9cee\n\n            ┌─kv──────────────────────────────────────────────────────────────────────┐\n            │ {'name':'neymar','age':'31','team':'psg','nationality':'brazil'}        │\n            └─────────────────────────────────────────────────────────────────────────┘\n            ```\n\n            **Single quote as quoting character**\n            ``` sql\n            arthur :) select extract_key_value_pairs('name:\\'neymar\\';\\'age\\':31;team:psg;nationality:brazil,last_key:last_value', ':', ';,', '\\'') as kv\n\n            SELECT extract_key_value_pairs('name:\\'neymar\\';\\'age\\':31;team:psg;nationality:brazil,last_key:last_value', ':', ';,', '\\'') as kv\n\n            Query id: 0e22bf6b-9844-414a-99dc-32bf647abd5e\n\n            ┌─kv───────────────────────────────────────────────────────────────────────────────────────────────────────────────────────┐\n            │ {'name':'neymar','age':'31','team':'psg','nationality':'brazil','last_key':'last_value'}                                 │\n            └──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────┘\n            ```\n\n            **Escape sequences without escape sequences support**\n            ``` sql\n            arthur :) select extract_key_value_pairs('age:a\\\\x0A\\\\n\\\\0') as kv\n\n            SELECT extract_key_value_pairs('age:a\\\\x0A\\\\n\\\\0') AS kv\n\n            Query id: e9fd26ee-b41f-4a11-b17f-25af6fd5d356\n\n            ┌─kv────────────────────┐\n            │ {'age':'a\\\\x0A\\\\n\\\\0'} │\n            └───────────────────────┘\n            ```",
	},
	extract_key_value_pairs_with_escaping: {
		description:
			"Same as `extract_key_value_pairs` but with escaping support.\n\n            Escape sequences supported: `\\x`, `\\N`, `\\a`, `\\b`, `\\e`, `\\f`, `\\n`, `\\r`, `\\t`, `\\v` and `\\0`.\n            Non standard escape sequences are returned as it is (including the backslash) unless they are one of the following:\n            `\\\\`, `'`, `\"`, `backtick`, `/`, `=` or ASCII control characters (c <= 31).\n\n            This function will satisfy the use case where pre-escaping and post-escaping are not suitable. For instance, consider the following\n            input string: `a: \"aaaa\\\"bbb\"`. The expected output is: `a: aaaa\\\"bbbb`.\n            - Pre-escaping: Pre-escaping it will output: `a: \"aaaa\"bbb\"` and `extract_key_value_pairs` will then output: `a: aaaa`\n            - Post-escaping: `extract_key_value_pairs` will output `a: aaaa\\` and post-escaping will keep it as it is.\n\n            Leading escape sequences will be skipped in keys and will be considered invalid for values.\n\n            **Escape sequences with escape sequence support turned on**\n            ``` sql\n            arthur :) select extract_key_value_pairs_with_escaping('age:a\\\\x0A\\\\n\\\\0') as kv\n\n            SELECT extract_key_value_pairs_with_escaping('age:a\\\\x0A\\\\n\\\\0') AS kv\n\n            Query id: 44c114f0-5658-4c75-ab87-4574de3a1645\n\n            ┌─kv───────────────┐\n            │ {'age':'a\\n\\n\\0'} │\n            └──────────────────┘\n            ```",
	},
	factorial: {
		description:
			"\nComputes the factorial of an integer value. It works with any native integer type including uint(8|16|32|64) and unt(8|16|32|64). The return type is uint64.\n\nThe factorial of 0 is 1. Likewise, the factorial() function returns 1 for any negative value. The maximum positive value for the input argument is 20, a value of 21 or greater will cause exception throw.\n",
		examples: "factorial:\n\n``` sql\nSELECT factorial(10)\n```\n\n``` text\n\n```\n",
		categories: "Mathematical",
	},
	first_significant_subdomain: {
		description:
			"\nReturns the \"first significant subdomain\".\n\nThe first significant subdomain is a second-level domain if it is 'com', 'net', 'org', or 'co'.\nOtherwise, it is a third-level domain.\n\nFor example, firstSignificantSubdomain('https://news.clickhouse.com/') = 'clickhouse', firstSignificantSubdomain ('https://news.clickhouse.com.tr/') = 'clickhouse'.\n\nThe list of \"insignificant\" second-level domains and other implementation details may change in the future.\n        ",
		examples:
			"firstSignificantSubdomain:\n\n``` sql\nSELECT first_significant_subdomain('https://news.clickhouse.com/')\n```\n\n``` text\n\n```\n",
		categories: "URL",
	},
	first_significant_subdomain_rfc: { description: 'Returns the "first significant subdomain" according to RFC 1034.', categories: "URL" },
	format_readable_decimal_size: {
		description: "\nAccepts the size (number of bytes). Returns a rounded size with a suffix (KB, MB, etc.) as a string.\n",
		examples: "formatReadableDecimalSize:\n\n``` sql\nSELECT format_readable_decimal_size(1000)\n```\n\n``` text\n\n```\n",
		categories: "OtherFunctions",
	},
	generate_ulid: {
		description:
			"\nGenerates a Universally Unique Lexicographically Sortable Identifier (ULID).\nThis function takes an optional argument, the value of which is discarded to generate different values in case the function is called multiple times.\nThe function returns a value of type fixed_string(26).\n",
		examples:
			"ulid:\n\n``` sql\nSELECT generate_ulid()\n```\n\n``` text\n\n```\nmultiple:\n\n``` sql\nSELECT generate_ulid(1), generate_ulid(2)\n```\n\n``` text\n\n```\n",
		categories: "ULID",
	},
	generate_uuidv7: {
		description:
			'Generates a UUID of version 7. The generated UUID contains the current Unix timestamp in milliseconds (48 bits), followed by version "7" (4 bits), a counter (42 bit, including a variant field "2", 2 bit) to distinguish UUIDs within a millisecond, and a random field (32 bits). For any given timestamp (unix_ts_ms), the counter starts at a random value and is incremented by 1 for each new UUID until the timestamp changes. In case the counter overflows, the timestamp field is incremented by 1 and the counter is reset to a random new start value. Function generateUUIDv7 guarantees that the counter field within a timestamp increments monotonically across all function invocations in concurrently running threads and queries.',
		syntax: "generate_uuidv7([expression])",
		args: "- expression:The expression is used to bypass common subexpression elimination if the function is called multiple times in a query but otherwise ignored. Optional.\n",
		returned: "A value of type UUID version 7.",
		examples:
			"uuid:\n\n``` sql\nSELECT generate_uuidv7()\n```\n\n``` text\n\n```\nmultiple:\n\n``` sql\nSELECT generate_uuidv7(1), generate_uuidv7(2)\n```\n\n``` text\n\n```\n",
		categories: "UUID",
	},
	generate_uuidv7_non_monotonic: {
		description:
			'Generates a UUID of version 7. The generated UUID contains the current Unix timestamp in milliseconds (48 bits), followed by version "7" (4 bits), and a random field (74 bit, including a 2-bit variant field "2") to distinguish UUIDs within a millisecond. This function is the fastest generateUUIDv7* function but it gives no monotonicity guarantees within a timestamp.',
		syntax: "generate_uuidv7_non_monotonic([expression])",
		args: "- expression:The expression is used to bypass common subexpression elimination if the function is called multiple times in a query but otherwise ignored. Optional.\n",
		returned: "A value of type UUID version 7.",
		examples:
			"uuid:\n\n``` sql\nSELECT generate_uuidv7_non_monotonic()\n```\n\n``` text\n\n```\nmultiple:\n\n``` sql\nSELECT generate_uuidv7_non_monotonic(1), generate_uuidv7_non_monotonic(2)\n```\n\n``` text\n\n```\n",
		categories: "UUID",
	},
	generate_uuidv7_thread_monotonic: {
		description:
			'Generates a UUID of version 7. The generated UUID contains the current Unix timestamp in milliseconds (48 bits), followed by version "7" (4 bits), a counter (42 bit, including a variant field "2", 2 bit) to distinguish UUIDs within a millisecond, and a random field (32 bits). For any given timestamp (unix_ts_ms), the counter starts at a random value and is incremented by 1 for each new UUID until the timestamp changes. In case the counter overflows, the timestamp field is incremented by 1 and the counter is reset to a random new start value. This function behaves like generateUUIDv7 but gives no guarantee on counter monotony across different simultaneous requests. Monotonicity within one timestamp is guaranteed only within the same thread calling this function to generate UUIDs.',
		syntax: "generate_uuidv7_thread_monotonic([expression])",
		args: "- expression:The expression is used to bypass common subexpression elimination if the function is called multiple times in a query but otherwise ignored. Optional.\n",
		returned: "A value of type UUID version 7.",
		examples:
			"uuid:\n\n``` sql\nSELECT generate_uuidv7_thread_monotonic()\n```\n\n``` text\n\n```\nmultiple:\n\n``` sql\nSELECT generate_uuidv7_thread_monotonic(1), generate_uuidv7_thread_monotonic(2)\n```\n\n``` text\n\n```\n",
		categories: "UUID",
	},
	has_token: { description: "Performs lookup of needle in haystack using tokenbf_v1 index." },
	has_token_case_insensitive: { description: "Performs case insensitive lookup of needle in haystack using tokenbf_v1 index." },
	is_dynamic_element_in_shared_data: {
		description:
			"\nReturns true for rows in dynamic column that are not separated into subcolumns and stored inside shared variant in binary form.\n",
		syntax: "is_dynamic_element_in_shared_data(dynamic)",
		args: "- dynamic:dynamic column\n",
		examples:
			"Example:\n\n``` sql\n\nCREATE TABLE test (d dynamic(max_types=2)) ENGINE = Memory;\nINSERT INTO test VALUES (NULL), (42), ('Hello, World!'), ([1, 2, 3]);\nSELECT d, is_dynamic_element_in_shared_data(d) FROM test;\n\n```\n\n``` text\n\n┌─d─────────────┬─is_dynamic_element_in_shared_data(d)─┐\n│ ᴺᵁᴸᴸ          │ false                                │\n│ 42            │ false                                │\n│ Hello, World! │ true                                 │\n│ [1,2,3]       │ true                                 │\n└───────────────┴──────────────────────────────────────┘\n\n```\n",
		categories: "Variant",
	},
	json_all_paths: {
		description: "\nReturns the list of all paths stored in each row in JSON column.\n",
		syntax: "json_all_paths(json)",
		args: "- json:JSON column\n",
		examples:
			'Example:\n\n``` sql\n\nCREATE TABLE test (json JSON(max_dynamic_paths=1)) ENGINE = Memory;\nINSERT INTO test FORMAT JSONEachRow {"json" : {"a" : 42}}, {"json" : {"b" : "Hello"}}, {"json" : {"a" : [1, 2, 3], "c" : "2020-01-01"}}\nSELECT json, json_all_paths(json) FROM test;\n\n```\n\n``` text\n\n┌─json─────────────────────────────────┬─json_all_paths(json)─┐\n│ {"a":"42"}                           │ [\'a\']                │\n│ {"b":"Hello"}                        │ [\'b\']                │\n│ {"a":["1","2","3"],"c":"2020-01-01"} │ [\'a\',\'c\']            │\n└──────────────────────────────────────┴──────────────────────┘\n\n```\n',
		categories: "JSON",
	},
	json_all_paths_with_types: {
		description: "\nReturns the list of all paths and their data types stored in each row in JSON column.\n",
		syntax: "json_all_paths_with_types(json)",
		args: "- json:JSON column\n",
		examples:
			'Example:\n\n``` sql\n\nCREATE TABLE test (json JSON(max_dynamic_paths=1)) ENGINE = Memory;\nINSERT INTO test FORMAT JSONEachRow {"json" : {"a" : 42}}, {"json" : {"b" : "Hello"}}, {"json" : {"a" : [1, 2, 3], "c" : "2020-01-01"}}\nSELECT json, json_all_paths_with_types(json) FROM test;\n\n```\n\n``` text\n\n┌─json─────────────────────────────────┬─json_all_paths_with_types(json)───────────────┐\n│ {"a":"42"}                           │ {\'a\':\'int64\'}                                 │\n│ {"b":"Hello"}                        │ {\'b\':\'string\'}                                │\n│ {"a":["1","2","3"],"c":"2020-01-01"} │ {\'a\':\'array(nullable(int64))\',\'c\':\'date\'}     │\n└──────────────────────────────────────┴───────────────────────────────────────────────┘\n\n```\n',
		categories: "JSON",
	},
	json_array_length: {
		description: "Returns the number of elements in the outermost JSON array. The function returns NULL if input JSON string is invalid.",
		categories: "JSON",
	},
	json_dynamic_paths: {
		description: "\nReturns the list of dynamic paths that are stored as separate subcolumns in JSON column.\n",
		syntax: "json_dynamic_paths(json)",
		args: "- json:JSON column\n",
		examples:
			'Example:\n\n``` sql\n\nCREATE TABLE test (json JSON(max_dynamic_paths=1)) ENGINE = Memory;\nINSERT INTO test FORMAT JSONEachRow {"json" : {"a" : 42}}, {"json" : {"b" : "Hello"}}, {"json" : {"a" : [1, 2, 3], "c" : "2020-01-01"}}\nSELECT json, json_dynamic_paths(json) FROM test;\n\n```\n\n``` text\n\n┌─json─────────────────────────────────┬─json_dynamic_paths(json)─┐\n│ {"a":"42"}                           │ [\'a\']                    │\n│ {"b":"Hello"}                        │ []                       │\n│ {"a":["1","2","3"],"c":"2020-01-01"} │ [\'a\']                    │\n└──────────────────────────────────────┴──────────────────────────┘\n\n```\n',
		categories: "JSON",
	},
	json_dynamic_paths_with_types: {
		description: "\nReturns the list of dynamic paths that are stored as separate subcolumns and their types in each row in JSON column.\n",
		syntax: "json_dynamic_paths_with_types(json)",
		args: "- json:JSON column\n",
		examples:
			'Example:\n\n``` sql\n\nCREATE TABLE test (json JSON(max_dynamic_paths=1)) ENGINE = Memory;\nINSERT INTO test FORMAT JSONEachRow {"json" : {"a" : 42}}, {"json" : {"b" : "Hello"}}, {"json" : {"a" : [1, 2, 3], "c" : "2020-01-01"}}\nSELECT json, json_dynamic_paths_with_types(json) FROM test;\n\n```\n\n``` text\n\n┌─json─────────────────────────────────┬─json_dynamic_paths_with_types(json)─┐\n│ {"a":"42"}                           │ {\'a\':\'int64\'}                       │\n│ {"b":"Hello"}                        │ {}                                  │\n│ {"a":["1","2","3"],"c":"2020-01-01"} │ {\'a\':\'array(nullable(int64))\'}      │\n└──────────────────────────────────────┴─────────────────────────────────────┘\n\n```\n',
		categories: "JSON",
	},
	json_merge_patch: { description: "Returns the merged JSON object string, which is formed by merging multiple JSON objects." },
	json_shared_data_paths: {
		description: "\nReturns the list of paths that are stored in shared data structure in JSON column.\n",
		syntax: "json_shared_data_paths(json)",
		args: "- json:JSON column\n",
		examples:
			'Example:\n\n``` sql\n\nCREATE TABLE test (json JSON(max_dynamic_paths=1)) ENGINE = Memory;\nINSERT INTO test FORMAT JSONEachRow {"json" : {"a" : 42}}, {"json" : {"b" : "Hello"}}, {"json" : {"a" : [1, 2, 3], "c" : "2020-01-01"}}\nSELECT json, json_shared_data_paths(json) FROM test;\n\n```\n\n``` text\n\n┌─json─────────────────────────────────┬─json_shared_data_paths(json)─┐\n│ {"a":"42"}                           │ []                          │\n│ {"b":"Hello"}                        │ [\'b\']                       │\n│ {"a":["1","2","3"],"c":"2020-01-01"} │ [\'c\']                       │\n└──────────────────────────────────────┴─────────────────────────────┘\n\n```\n',
		categories: "JSON",
	},
	json_shared_data_paths_with_types: {
		description: "\nReturns the list of paths that are stored in shared data structure and their types in each row in JSON column.\n",
		syntax: "json_shared_data_paths_with_types(json)",
		args: "- json:JSON column\n",
		examples:
			'Example:\n\n``` sql\n\nCREATE TABLE test (json json(max_dynamic_paths=1)) ENGINE = Memory;\nINSERT INTO test FORMAT JSONEachRow {"json" : {"a" : 42}}, {"json" : {"b" : "Hello"}}, {"json" : {"a" : [1, 2, 3], "c" : "2020-01-01"}}\nSELECT json, json_shared_data_paths_with_types(json) FROM test;\n\n```\n\n``` text\n\n┌─json─────────────────────────────────┬─json_shared_data_paths_with_types(json)─┐\n│ {"a":"42"}                           │ {\'a\':\'int64\'}                           │\n│ {"b":"Hello"}                        │ {}                                      │\n│ {"a":["1","2","3"],"c":"2020-01-01"} │ {\'a\':\'array(nullable(int64))\'}          │\n└──────────────────────────────────────┴─────────────────────────────────────────┘\n\n```\n',
		categories: "JSON",
	},
	length: {
		description:
			'\nCalculates the length of the string or array.\n\nFor string or fixed_string argument: calculates the number of bytes in string.\n[example:string1]\n\nFor Array argument: calculates the number of elements in the array.\n[example:arr1]\n\nIf applied for fixed_string argument, the function is a constant expression:\n[example:constexpr]\n\nPlease note that the number of bytes in a string is not the same as the number of Unicode "code points"\nand it is not the same as the number of Unicode "grapheme clusters" (what we usually call "characters")\nand it is not the same as the visible string width.\n[example:unicode]\n\nIt is ok to have ASCII NUL bytes in strings, and they will be counted as well.\n[example:nul]\n',
		examples:
			"string1:\n\n``` sql\nSELECT length('Hello, world!')\n```\n\n``` text\n\n```\narr1:\n\n``` sql\nSELECT length(['Hello'], ['world'])\n```\n\n``` text\n\n```\nconstexpr:\n\n``` sql\nWITH 'hello' || to_string(number) AS str\nSELECT str, \n       is_constant(length(str)) AS str_length_is_constant, \n       is_constant(length(str::fixed_string(6))) AS fixed_str_length_is_constant\nFROM numbers(3)\n```\n\n``` text\n\n```\nunicode:\n\n``` sql\nSELECT 'ёлка' AS str1, length(str1), length_utf8(str1), normalize_utf8_nfkd(str1) AS str2, length(str2), length_utf8(str2)\n```\n\n``` text\n\n```\nnul:\n\n``` sql\nSELECT 'abc\\0\\0\\0' AS str, length(str)\n```\n\n``` text\n\n```\n",
		categories: "Arrays",
	},
	map_all: {
		description: "The same as arrayAll.",
		examples: "map_all:\n\n``` sql\nSELECT map_all((k, v) -> v = 1, map_cast('k1', 1, 'k2', 2))\n```\n\n``` text\n\n```\n",
		categories: "Maps",
	},
	map_apply: {
		description: "The same as arrayMap.",
		examples: "map_apply:\n\n``` sql\nSELECT map_apply((k, v) -> (k, v * 2), map_cast('k1', 1, 'k2', 2))\n```\n\n``` text\n\n```\n",
		categories: "Maps",
	},
	map_concat: {
		description: "The same as array_concat.",
		examples: "map_concat:\n\n``` sql\nSELECT map_concat(map_cast('k1', 'v1'), map_cast('k2', 'v2'))\n```\n\n``` text\n\n```\n",
		categories: "Maps",
	},
	map_contains: {
		description: "Checks whether the map has the specified key.",
		examples: "map_contains:\n\n``` sql\nSELECT map_contains(map_cast('k1', 'v1', 'k2', 'v2'), 'k1')\n```\n\n``` text\n\n```\n",
		categories: "Maps",
	},
	map_contains_key_like: {
		description: "Checks whether map contains key LIKE specified pattern.",
		examples:
			"map_contains_key_like:\n\n``` sql\nSELECT map_contains_key_like(map_cast('k1-1', 1, 'k2-1', 2), 'k1%')\n```\n\n``` text\n\n```\n",
		categories: "Maps",
	},
	map_exists: {
		description: "The same as arrayExists.",
		examples: "map_exists:\n\n``` sql\nSELECT map_exists((k, v) -> v = 1, map_cast('k1', 1, 'k2', 2))\n```\n\n``` text\n\n```\n",
		categories: "Maps",
	},
	map_extract_key_like: {
		description: "Returns a map with elements which key matches the specified pattern.",
		examples:
			"map_extract_key_like:\n\n``` sql\nSELECT map_extract_key_like(map_cast('k1-1', 1, 'k2-1', 2), 'k1%')\n```\n\n``` text\n\n```\n",
		categories: "Maps",
	},
	map_filter: {
		description: "The same as arrayFilter.",
		examples: "map_filter:\n\n``` sql\nSELECT map_filter((k, v) -> v > 1, map_cast('k1', 1, 'k2', 2))\n```\n\n``` text\n\n```\n",
		categories: "Maps",
	},
	map_keys: {
		description: "Returns an array with the keys of map.",
		examples: "map_keys:\n\n``` sql\nSELECT map_keys(map_cast('k1', 'v1', 'k2', 'v2'))\n```\n\n``` text\n\n```\n",
		categories: "Maps",
	},
	map_reverse_sort: {
		description: "The same as arrayReverseSort.",
		examples:
			"map_reverse_sort:\n\n``` sql\nSELECT map_reverse_sort((k, v) -> v, map_cast('k1', 3, 'k2', 1, 'k3', 2))\n```\n\n``` text\n\n```\n",
		categories: "Maps",
	},
	map_sort: {
		description: "The same as arraySort.",
		examples: "map_sort:\n\n``` sql\nSELECT map_sort((k, v) -> v, map_cast('k1', 3, 'k2', 1, 'k3', 2))\n```\n\n``` text\n\n```\n",
		categories: "Maps",
	},
	map_values: {
		description: "Returns an array with the values of map.",
		examples: "map_values:\n\n``` sql\nSELECT map_values(map_cast('k1', 'v1', 'k2', 'v2'))\n```\n\n``` text\n\n```\n",
		categories: "Maps",
	},
	morton_decode: {
		description:
			"\nDecodes a Morton encoding (ZCurve) into the corresponding unsigned integer tuple\n\nThe function has two modes of operation:\n- Simple\n- Expanded\n\nSimple: accepts a resulting tuple size as a first argument and the code as a second argument.\n[example:simple]\nWill decode into: `(1,2,3,4)`\nThe resulting tuple size cannot be more than 8\n\nExpanded: accepts a range mask (tuple) as a first argument and the code as a second argument.\nEach number in mask configures the amount of range shrink\n1 - no shrink\n2 - 2x shrink\n3 - 3x shrink\n....\nUp to 8x shrink.\n[example:range_shrank]\nNote: see mortonEncode() docs on why range change might be beneficial.\nStill limited to 8 numbers at most.\n\nMorton code for one argument is always the argument itself (as a tuple).\n[example:identity]\nProduces: `(1)`\n\nYou can shrink one argument too:\n[example:identity_shrank]\nProduces: `(128)`\n\nThe function accepts a column of codes as a second argument:\n[example:from_table]\n\nThe range tuple must be a constant:\n[example:from_table_range]\n",
		examples:
			"simple:\n\n``` sql\nSELECT morton_decode(4, 2149)\n```\n\n``` text\n\n```\nrange_shrank:\n\n``` sql\nSELECT morton_decode((1,2), 1572864)\n```\n\n``` text\n\n```\nidentity:\n\n``` sql\nSELECT morton_decode(1, 1)\n```\n\n``` text\n\n```\nidentity_shrank:\n\n``` sql\nSELECT morton_decode(tuple(2), 32768)\n```\n\n``` text\n\n```\nfrom_table:\n\n``` sql\nSELECT morton_decode(2, code) FROM table\n```\n\n``` text\n\n```\nfrom_table_range:\n\n``` sql\nSELECT morton_decode((1,2), code) FROM table\n```\n\n``` text\n\n```\n",
		categories: "Encoding",
	},
	morton_encode: {
		description:
			"\nCalculates Morton encoding (ZCurve) for a list of unsigned integers\n\nThe function has two modes of operation:\n- Simple\n- Expanded\n\nSimple: accepts up to 8 unsigned integers as arguments and produces a UInt64 code.\n[example:simple]\n\nExpanded: accepts a range mask (tuple) as a first argument and up to 8 unsigned integers as other arguments.\nEach number in mask configures the amount of range expansion\n1 - no expansion\n2 - 2x expansion\n3 - 3x expansion\n....\nUp to 8x expansion.\n[example:range_expanded]\nNote: tuple size must be equal to the number of the other arguments\n\nRange expansion can be beneficial when you need a similar distribution for arguments with wildly different ranges (or cardinality)\nFor example: 'IP Address' (0...FFFFFFFF) and 'Country code' (0...FF)\n\nMorton encoding for one argument is always the argument itself.\n[example:identity]\nProduces: `1`\n\nYou can expand one argument too:\n[example:identity_expanded]\nProduces: `32768`\n\nThe function also accepts columns as arguments:\n[example:from_table]\n\nBut the range tuple must still be a constant:\n[example:from_table_range]\n\nPlease note that you can fit only so much bits of information into Morton code as uint64 has.\nTwo arguments will have a range of maximum 2^32 (64/2) each\nThree arguments: range of max 2^21 (64/3) each\nAnd so on, all overflow will be clamped to zero\n",
		examples:
			"simple:\n\n``` sql\nSELECT morton_encode(1, 2, 3)\n```\n\n``` text\n\n```\nrange_expanded:\n\n``` sql\nSELECT morton_encode((1,2), 1024, 16)\n```\n\n``` text\n\n```\nidentity:\n\n``` sql\nSELECT morton_encode(1)\n```\n\n``` text\n\n```\nidentity_expanded:\n\n``` sql\nSELECT morton_encode(tuple(2), 128)\n```\n\n``` text\n\n```\nfrom_table:\n\n``` sql\nSELECT morton_encode(n1, n2) FROM table\n```\n\n``` text\n\n```\nfrom_table_range:\n\n``` sql\nSELECT morton_encode((1,2), n1, n2) FROM table\n```\n\n``` text\n\n```\n",
		categories: "Encoding",
	},
	multiply_decimal: {
		description:
			"Decimal multiplication with given precision. Slower than simple `divide`, but has controlled precision and no sound overflows",
	},
	port: {
		description: "Returns the port or `default_port` if there is no port in the URL (or in case of validation error).",
		categories: "URL",
	},
	port_rfc: { description: "Similar to `port`, but conforms to RFC 3986.", categories: "URL" },
	positive_modulo: {
		description:
			"\nCalculates the remainder when dividing `a` by `b`. Similar to function `modulo` except that `positiveModulo` always return non-negative number.\nReturns the difference between `a` and the nearest integer not greater than `a` divisible by `b`.\nIn other words, the function returning the modulus (modulo) in the terms of Modular Arithmetic.\n        ",
		examples: "positiveModulo:\n\n``` sql\nSELECT positive_modulo(-1, 10);\n```\n\n``` text\n\n```\n",
		categories: "Arithmetic",
	},
	positive_modulo_or_null: {
		description:
			"\nCalculates the remainder when dividing `a` by `b`. Similar to function `positiveModulo` except that `positiveModuloOrNull` will return NULL\nif the right argument is 0.\n        ",
		examples: "positive_modulo_or_null:\n\n``` sql\nSELECT positive_modulo_or_null(1, 0);\n```\n\n``` text\n\n```\n",
		categories: "Arithmetic",
	},
	rand_bernoulli: {
		description:
			"\nReturns a random number from the Bernoulli distribution.\nAccepts two parameters - probability of success.\n\nTypical usage:\n[example:typical]\n",
		examples: "typical:\n\n``` sql\nSELECT rand_bernoulli(0.1) FROM numbers(100000);\n```\n\n``` text\n\n```\n",
		categories: "Distribution",
	},
	rand_binomial: {
		description:
			"\nReturns a random number from the binomial distribution.\nAccepts two parameters - number of experiments and probability of success in each experiment.\n\nTypical usage:\n[example:typical]\n",
		examples: "typical:\n\n``` sql\nSELECT rand_binomial(10, 0.1) FROM numbers(100000);\n```\n\n``` text\n\n```\n",
		categories: "Distribution",
	},
	rand_canonical: {
		description:
			"\nThe function generates pseudo random results with independent and identically distributed uniformly distributed values in [0, 1).\nNon-deterministic. Return type is Float64.\n        ",
		examples: "randCanonical:\n\n``` sql\nSELECT rand_canonical()\n```\n\n``` text\n\n```\n",
		categories: "Mathematical",
	},
	rand_chi_squared: {
		description:
			"\nReturns a random number from the chi-squared distribution (a distribution of a sum of the squares of k independent standard normal random variables).\nAccepts one parameter - degree of freedom.\n\nTypical usage:\n[example:typical]\n",
		examples: "typical:\n\n``` sql\nSELECT rand_chi_squared(5) FROM numbers(100000);\n```\n\n``` text\n\n```\n",
		categories: "Distribution",
	},
	rand_exponential: {
		description:
			"\nReturns a random number from the exponential distribution.\nAccepts one parameter.\n\nTypical usage:\n[example:typical]\n",
		examples: "typical:\n\n``` sql\nSELECT rand_exponential(0, 5) FROM numbers(100000);\n```\n\n``` text\n\n```\n",
		categories: "Distribution",
	},
	rand_fisher_f: {
		description:
			"\nReturns a random number from the f-distribution.\nThe F-distribution is the distribution of X = (S1 / d1) / (S2 / d2) where d1 and d2 are degrees of freedom.\nAccepts two parameters - degrees of freedom.\n\nTypical usage:\n[example:typical]\n",
		examples: "typical:\n\n``` sql\nSELECT rand_fisher_f(5) FROM numbers(100000);\n```\n\n``` text\n\n```\n",
		categories: "Distribution",
	},
	rand_log_normal: {
		description:
			"\nReturns a random number from the lognormal distribution (a distribution of a random variable whose logarithm is normally distributed).\nAccepts two parameters - mean and variance.\n\nTypical usage:\n[example:typical]\n",
		examples: "typical:\n\n``` sql\nSELECT rand_log_normal(0, 5) FROM numbers(100000);\n```\n\n``` text\n\n```\n",
		categories: "Distribution",
	},
	rand_negative_binomial: {
		description:
			"\nReturns a random number from the negative binomial distribution.\nAccepts two parameters - number of experiments and probability of success in each experiment.\n\nTypical usage:\n[example:typical]\n",
		examples: "typical:\n\n``` sql\nSELECT rand_negative_binomial(10, 0.1) FROM numbers(100000);\n```\n\n``` text\n\n```\n",
		categories: "Distribution",
	},
	rand_normal: {
		description:
			"\nReturns a random number from the normal distribution.\nAccepts two parameters - mean and variance.\n\nTypical usage:\n[example:typical]\n",
		examples: "typical:\n\n``` sql\nSELECT rand_normal(0, 5) FROM numbers(100000);\n```\n\n``` text\n\n```\n",
		categories: "Distribution",
	},
	rand_poisson: {
		description:
			"\nReturns a random number from the poisson distribution.\nAccepts two parameters - the mean number of occurrences.\n\nTypical usage:\n[example:typical]\n",
		examples: "typical:\n\n``` sql\nSELECT rand_poisson(3) FROM numbers(100000);\n```\n\n``` text\n\n```\n",
		categories: "Distribution",
	},
	rand_student_t: {
		description:
			"\nReturns a random number from the t-distribution.\nAccepts one parameter - degree of freedom.\n\nTypical usage:\n[example:typical]\n",
		examples: "typical:\n\n``` sql\nSELECT rand_student_t(5) FROM numbers(100000);\n```\n\n``` text\n\n```\n",
		categories: "Distribution",
	},
	rand_uniform: {
		description:
			"\nReturns a random number from the uniform distribution in the specified range.\nAccepts two parameters - minimum bound and maximum bound.\n\nTypical usage:\n[example:typical]\n",
		examples: "typical:\n\n``` sql\nSELECT rand_uniform(0, 1) FROM numbers(100000);\n```\n\n``` text\n\n```\n",
		categories: "Distribution",
	},
	reverse_dns_query: {
		description: "Performs a reverse DNS query to get the PTR records associated with the IP address",
		syntax: "reverse_dns_query(address)",
		args: "- address:An IPv4 or IPv6 address. [String](../../sql-reference/data-types/string.md)\n",
		returned: "Associated domains (PTR records). [String](../../sql-reference/data-types/string.md).",
		examples:
			":\n\n``` sql\nSELECT reverse_dns_query('192.168.0.2');\n```\n\n``` text\n\n┌─reverse_dns_query('192.168.0.2')────────────┐\n│  ['test2.example.com','test3.example.com']  │\n└─────────────────────────────────────────────┘\n\n```\n",
	},
	structure_to_capn_proto_schema: {
		description: "\nFunction that converts proton table structure to CapnProto format schema\n",
		examples:
			"random:\n\n``` sql\nSELECT structure_to_capn_proto_schema('s string, x uint32', 'MessageName') format TSVRaw\n```\n\n``` text\nstruct MessageName\n{\n    s @0 : Data;\n    x @1 : UInt32;\n}\n```\n",
		categories: "Other",
	},
	structure_to_protobuf_schema: {
		description: "\nFunction that converts proton table structure to Protobuf format schema\n",
		examples:
			"random:\n\n``` sql\nSELECT structure_to_proto_schema('s string, x uint32', 'MessageName') format TSVRaw\n```\n\n``` text\nsyntax = \"proto3\";\n\nmessage MessageName\n{\n    bytes s = 1;\n    uint32 x = 2;\n}\n```\n",
		categories: "Other",
	},
	subtract_interval: {
		description:
			"\nAdds an negated interval to another interval or tuple of intervals. The returned value is tuple of intervals.\n[example:tuple]\n[example:interval1]\n\nIf the types of the first interval (or the interval in the tuple) and the second interval are the same they will be merged into one interval.\n[example:interval2]\n",
		examples:
			"tuple:\n\n``` sql\nSELECT subtract_interval((INTERVAL 1 DAY, INTERVAL 1 YEAR), INTERVAL 1 MONTH)\n```\n\n``` text\n\n```\ninterval1:\n\n``` sql\nSELECT subtract_interval(INTERVAL 1 DAY, INTERVAL 1 MONTH)\n```\n\n``` text\n\n```\ninterval2:\n\n``` sql\nSELECT subtract_interval(INTERVAL 2 DAY, INTERVAL 1 DAY)\n```\n\n``` text\n\n```\n",
		categories: "Dates and Times",
	},
	subtract_tuple_of_intervals: {
		description: "\nConsecutively subtracts a tuple of intervals from a Date or a DateTime.\n[example:tuple]\n",
		examples:
			"tuple:\n\n``` sql\nWITH to_date('2018-01-01') AS date SELECT subtract_tuple_of_intervals(date, (INTERVAL 1 DAY, INTERVAL 1 YEAR))\n```\n\n``` text\n\n```\n",
		categories: "Dates and Times",
	},
	time_diff: {
		description:
			"\nReturns the difference between two dates or dates with time values. The difference is calculated in seconds units (see to_relative_second_num).\nIt is same as `date_diff` and was added only for MySQL support. `date_diff` is preferred.\n\nExample:\n[example:typical]\n",
		examples: "typical:\n\n``` sql\nSELECT time_diff(utc_timestamp(), now());\n```\n\n``` text\n\n```\n",
		categories: "Dates and Times",
	},
	top_level_domain: {
		description:
			"\nExtracts the the top-level domain from a URL.\n\nReturns an empty string if the argument cannot be parsed as a URL or does not contain a top-level domain.\n        ",
		examples:
			"topLevelDomain:\n\n``` sql\nSELECT top_level_domain('svn+ssh://www.some.svn-hosting.com:80/repo/trunk')\n```\n\n``` text\n\n```\n",
		categories: "URL",
	},
	top_level_domain_rfc: { description: "Similar to top_level_domain, but conforms to RFC 3986.", categories: "URL" },
	try_decrypt: { description: "Similar to `decrypt`, but returns NULL if decryption fails because of using the wrong key." },
	ulid_string_to_datetime: {
		description:
			"\nThis function extracts the timestamp from a ULID and returns it as a DateTime64(3) typed value.\nThe function expects the ULID to be provided as the first argument, which can be either a string or a fixed_string(26) data type.\nAn optional second argument can be passed to specify a timezone for the timestamp.\n",
		examples:
			"ulid:\n\n``` sql\nSELECT ulid_string_to_datetime(generate_ulid())\n```\n\n``` text\n\n```\ntimezone:\n\n``` sql\nSELECT ulid_string_to_datetime(generate_ulid(), 'Asia/Istanbul')\n```\n\n``` text\n\n```\n",
		categories: "ULID",
	},
	utc_timestamp: {
		description:
			"\nReturns the current date and time at the moment of query analysis. The function is a constant expression.\nSame as `now('UTC')`. Was added only for MySQL support. `now` is preferred.\n\nExample:\n[example:typical]\n",
		examples: "typical:\n\n``` sql\nSELECT utc_timestamp();\n```\n\n``` text\n\n```\n",
		categories: "Dates and Times",
	},
	uuid_to_num: {
		description:
			"\nThis function accepts a UUID and returns a FixedString(16) as its binary representation, with its format optionally specified by variant (Big-endian by default).\n",
		examples:
			"uuid:\n\n``` sql\nselect toUUID(UUIDNumToString(toFixedString('a/<@];!~p{jTj={)', 16))) as uuid, UUIDToNum(uuid) as uuidNum, UUIDToNum(uuid, 2) as uuidMsNum\n```\n\n``` text\n\n┌─uuid─────────────────────────────────┬─uuidNum──────────┬─uuidMsNum────────┐\n│ 612f3c40-5d3b-217e-707b-6a546a3d7b29 │ a/<@];!~p{jTj={) │ @</a];!~p{jTj={) │\n└──────────────────────────────────────┴──────────────────┴──────────────────┘\n\n```\n",
		categories: "UUID",
	},
	uuidv7_to_datetime: {
		description:
			"\nThis function extracts the timestamp from a UUID and returns it as a DateTime64(3) typed value.\nThe function expects the UUID having version 7 to be provided as the first argument.\nAn optional second argument can be passed to specify a timezone for the timestamp.\n",
		examples:
			"uuid:\n\n``` sql\nselect UUIDv7ToDateTime(generateUUIDv7())\n```\n\n``` text\n\n```\nuuid:\n\n``` sql\nselect generateUUIDv7() as uuid, UUIDv7ToDateTime(uuid), UUIDv7ToDateTime(uuid, 'America/New_York')\n```\n\n``` text\n\n```\n",
		categories: "UUID",
	},
	variant_element: {
		description: "\nExtracts a column with specified type from a `Variant` column.\n",
		syntax: "variantElement(variant, type_name, [, default_value])",
		args: "- variant:Variant column\n- type_name:The name of the variant type to extract\n- default_value:The default value that will be used if variant doesn't have variant with specified type. Can be any type. Optional\n",
		examples:
			"Example:\n\n``` sql\n\nCREATE TABLE test (v Variant(UInt64, String, Array(UInt64))) ENGINE = Memory;\nINSERT INTO test VALUES (NULL), (42), ('Hello, World!'), ([1, 2, 3]);\nSELECT v, variantElement(v, 'String'), variantElement(v, 'UInt64'), variantElement(v, 'Array(UInt64)') FROM test;\n```\n\n``` text\n\n┌─v─────────────┬─variantElement(v, 'String')─┬─variantElement(v, 'UInt64')─┬─variantElement(v, 'Array(UInt64)')─┐\n│ ᴺᵁᴸᴸ          │ ᴺᵁᴸᴸ                        │                        ᴺᵁᴸᴸ │ []                                 │\n│ 42            │ ᴺᵁᴸᴸ                        │                          42 │ []                                 │\n│ Hello, World! │ Hello, World!               │                        ᴺᵁᴸᴸ │ []                                 │\n│ [1,2,3]       │ ᴺᵁᴸᴸ                        │                        ᴺᵁᴸᴸ │ [1,2,3]                            │\n└───────────────┴─────────────────────────────┴─────────────────────────────┴────────────────────────────────────┘\n\n```\n",
		categories: "variant",
	},
	variant_type: {
		description: "\nReturns the variant type name for each row of `variant` column. If row contains NULL, it returns 'none' for it.\n",
		syntax: "variant_type(variant)",
		args: "- variant:Variant column\n",
		examples:
			"Example:\n\n``` sql\n\nCREATE TABLE test (v Variant(UInt64, String, Array(UInt64))) ENGINE = Memory;\nINSERT INTO test VALUES (NULL), (42), ('Hello, World!'), ([1, 2, 3]);\nSELECT variantType(v) FROM test;\n```\n\n``` text\n\n┌─variantType(v)─┐\n│ None           │\n│ UInt64         │\n│ String         │\n│ Array(UInt64)  │\n└────────────────┘\n\n```\n",
		categories: "Variants",
	},
	xxh3: {
		description: "Calculates value of XXH3 64-bit hash function. Refer to https://github.com/Cyan4973/xxHash for detailed documentation.",
		examples: "hash:\n\n``` sql\nSELECT xxh3('ClickHouse')\n```\n\n``` text\n\n```\n",
		categories: "Hash",
	},
};
