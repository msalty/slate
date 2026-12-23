# Sourced by the checks. The portals' pages take a session, not a password:
#
#   -b "$(session http://127.0.0.1:18390 admin admin the-password)"
session() { # URL PORTAL NAME PASSWORD: signs in, prints the cookie
  curl -s --noproxy '*' -D - -o /dev/null -H "Origin: $1" --data-urlencode "name=$3" --data-urlencode "password=$4" \
    "$1/$2/sign-in" | tr -d '\r' | sed -n "s/^[Ss]et-[Cc]ookie: \(slate_$2=[0-9a-f]*\);.*/\1/p"
}
